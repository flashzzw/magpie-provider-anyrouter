import { readBodyText } from "./body-inspection.mjs";
import { changedBodyHeaders, inspectedJSON } from "./request.mjs";
import { streamHeaders } from "./response.mjs";
import { isRecord, throwIfAborted } from "./safety.mjs";
import { wholeResponseEvents } from "./whole-response-events.mjs";

const GENERATION = /\/(?:responses|chat\/completions|messages)\/?$/;
const GEMINI_STREAM = /\/models\/([^/]+):streamGenerateContent$/;
const EVENT_STREAM = /^text\/event-stream\s*(?:;|$)/i;
const RESPONSE_LIMIT = 32 * 1024 * 1024;
export const WHOLE_RESPONSE_TIMEOUT_MS = 15000;

// Magpie's alias is the selection identity, even if the model sent on the
// wire has another ID. No rule is read from a request header value itself.
export function modelStreamOff(options) {
  if (!isRecord(options)) return new Set();
  return new Set(Object.entries(options).filter(([id, enabled]) =>
    enabled === false && id.length > 0 && id === id.trim()).map(([id]) => id));
}

// Only called for validated JSON. Recognize strings as single tokens so that
// quoted punctuation and nested fields cannot affect the top-level edits.
function wholeJSON(text, protocol) {
  const members = [];
  const open = text.indexOf("{");
  let depth = 1, start = open + 1, valueStart, key, end;
  for (let index = start; depth > 0; index++) {
    const token = text[index];
    if (token === '"') {
      const quote = index;
      for (index++; text[index] !== '"'; index++) {
        if (text[index] === "\\") index++;
      }
      if (depth === 1 && key === undefined) key = JSON.parse(text.slice(quote, index + 1));
      continue;
    }
    if (depth === 1) {
      if (token === ":") {
        valueStart = index + 1;
      } else if (token === "," || token === "}") {
        const member = text.slice(start, index);
        if (key === "stream") {
          const value = text.slice(valueStart, index);
          members.push(text.slice(start, valueStart) + value.match(/^\s*/)[0] + "false" + value.match(/\s*$/)[0]);
        } else if (key !== "stream_options" || protocol !== "chat") {
          members.push(member);
        }
        key = undefined;
        start = index + 1;
        end = index;
      }
    }
    if (token === "{" || token === "[") depth++;
    else if (token === "}" || token === "]") depth--;
  }
  return text.slice(0, open + 1) + members.join(",") + text.slice(end);
}

export async function prepareWholeRequest({ target, init, url, protocol, modelHint, streamOff }) {
  if (!streamOff.size || (modelHint && !streamOff.has(modelHint)) ||
      (init.method ?? (target instanceof Request ? target.method : "GET")).toUpperCase() !== "POST") return null;

  if (protocol === "gemini") {
    const upstream = new URL(url);
    const match = GEMINI_STREAM.exec(upstream.pathname);
    if (!match) return null;
    let model = modelHint || match[1];
    if (!modelHint) {
      try { model = decodeURIComponent(model); } catch { return null; }
    }
    if (!streamOff.has(model)) return null;
    const formats = upstream.searchParams.getAll("alt");
    const alt = formats[0] ?? "json";
    if (formats.length > 1 || (alt !== "sse" && alt !== "json")) {
      return { error: transportError(protocol, 400, "关闭上游流式的 Gemini 模型仅支持 SSE 或 JSON 响应格式。") };
    }
    upstream.pathname = upstream.pathname.replace(/:streamGenerateContent$/, ":generateContent");
    upstream.searchParams.delete("alt");
    init.headers.set("accept", "application/json");
    return { url: upstream.href, format: alt };
  }

  if (!protocol || !GENERATION.test(new URL(url).pathname)) return null;
  const parsed = await inspectedJSON(target, init, GENERATION, { byteBody: true });
  if (!parsed) {
    return modelHint ? { error: transportError(protocol, 400, "无法读取此模型的生成请求以应用非流式设置。") } : null;
  }
  if (parsed.body.stream !== true || !streamOff.has(modelHint || parsed.body.model)) return null;
  init.body = wholeJSON(parsed.text, protocol);
  changedBodyHeaders(init.headers);
  init.headers.set("accept", "application/json");
  return { url, format: "sse" };
}

function transportError(protocol, status, message) {
  let envelope;
  if (protocol === "gemini") {
    envelope = { error: { code: status, status: status === 400 ? "INVALID_ARGUMENT" : "UNAVAILABLE", message } };
  } else if (protocol === "anthropic") {
    envelope = { type: "error", error: { type: status === 400 ? "invalid_request_error" : "api_error", message } };
  } else {
    envelope = { error: { type: status === 400 ? "invalid_request_error" : "server_error", code: "anyrouter_stream_adaptation", message } };
  }
  return Response.json(envelope, { status, headers: { "x-magpie-sign-in": "kept" } });
}

function sseBody(events, signal) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    pull(controller) {
      throwIfAborted(signal);
      const { value, done } = events.next();
      if (done) return controller.close();
      const name = value.name ? `event: ${value.name}\n` : "";
      controller.enqueue(encoder.encode(`${name}data: ${value.raw ?? JSON.stringify(value.data)}\n\n`));
    },
    cancel() { events.return(); },
  });
}

function* geminiEvent(text) {
  // Literal line breaks are only allowed outside strings in valid JSON.
  yield { raw: text.replace(/[\r\n]/g, "") };
}

export async function restoreStream(response, { protocol, format, signal, timeoutMs }) {
  if (!response.ok) return response;
  const sse = EVENT_STREAM.test(response.headers.get("content-type") ?? "");
  const failure = () => transportError(protocol, 502, "AnyRouter 的非流式回复无法转换为所请求的流式格式。");
  if (sse || timeoutMs <= 0 || signal?.aborted) {
    void response.body?.cancel().catch(() => {});
    throwIfAborted(signal);
    return failure();
  }
  const text = await readBodyText(response, { maxBytes: RESPONSE_LIMIT, timeoutMs: Math.ceil(timeoutMs), signal });
  throwIfAborted(signal);
  if (text === null) return failure();
  let data;
  try { data = JSON.parse(text); } catch { return failure(); }

  let events;
  if (protocol === "gemini") {
    if (!isRecord(data) || data.error || !(Array.isArray(data.candidates) || isRecord(data.promptFeedback)) ||
        (Array.isArray(data.candidates) && !data.candidates.every(isRecord))) return failure();
    events = geminiEvent(text);
  } else {
    events = wholeResponseEvents(protocol, data);
    if (!events) return failure();
  }
  const headers = streamHeaders(response.headers);
  headers.set("content-type", format === "sse" ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8");
  const body = format === "sse" ? sseBody(events, signal) : `[${text}]`;
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}
