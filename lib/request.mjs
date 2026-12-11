import { randomUUID } from "node:crypto";
import { isRecord, throwIfAborted } from "./safety.mjs";
import { redactResponsesBody } from "./content-filter.mjs";
import { readCloneText } from "./body-inspection.mjs";

const MAX_BODY = 4 * 1024 * 1024;
const CLAUDE_DEVICE_ID = randomUUID();
const CODEX_INSTALLATION_ID = randomUUID();
const CLAUDE_SYSTEM_INTRO = "You are Claude Code, Anthropic's official CLI for Claude.";
const CLAUDE_AGENT_INTRO = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";

export async function inspectedJSON(input, init, path, { byteBody = false } = {}) {
  const request = input instanceof Request ? input : null;
  const signal = init.signal ?? request?.signal;
  throwIfAborted(signal);
  let url;
  try { url = new URL(request ? request.url : input); } catch { return null; }
  if (!path.test(url.pathname) || (init.method ?? request?.method ?? "GET").toUpperCase() !== "POST") return null;
  const headers = new Headers(request?.headers);
  new Headers(init.headers ?? {}).forEach((v, k) => headers.set(k, v));
  if (headers.has("content-encoding") && headers.get("content-encoding").toLowerCase() !== "identity") return null;
  const type = headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (type && type !== "application/json" && !type.endsWith("+json")) return null;
  let text = init.body;
  if (text == null && request) text = await readCloneText(request, { maxBytes: MAX_BODY, timeoutMs: 2000, signal });
  if (byteBody && (ArrayBuffer.isView(text) || text instanceof ArrayBuffer)) {
    if (text.byteLength > MAX_BODY) return null;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(text); } catch { return null; }
  }
  throwIfAborted(signal);
  if (typeof text !== "string" || text.length > MAX_BODY || new TextEncoder().encode(text).byteLength > MAX_BODY) return null;
  let body;
  try { body = JSON.parse(text); } catch { return null; }
  return isRecord(body) ? { body, text, url, headers, signal } : null;
}
export function changedBodyHeaders(headers) {
  for (const name of ["content-length", "content-md5", "digest", "content-digest"]) headers.delete(name);
}
export async function prepareAnthropicRequest(input, init = {}, { compatibility = true } = {}) {
  if (!compatibility) return init;
  const parsed = await inspectedJSON(input, init, /\/messages\/?$/);
  if (!parsed) return init;
  const { body, url, headers } = parsed;
  if (body.metadata !== undefined && !isRecord(body.metadata)) return init;
  let changed = false;
  if (typeof body.system === "string" && body.system.trim()) {
    body.system = [
      { type: "text", text: CLAUDE_SYSTEM_INTRO },
      { type: "text", text: CLAUDE_AGENT_INTRO, cache_control: { type: "ephemeral" } },
      { type: "text", text: body.system, cache_control: { type: "ephemeral" } },
    ]; changed = true;
  }
  const sessionId = headers.get("x-claude-code-session-id") || headers.get("x-session-id") || randomUUID();
  headers.set("x-claude-code-session-id", sessionId);
  if (body.context_management === undefined) { body.context_management = { edits: [{ type: "clear_thinking_20251015", keep: "all" }] }; changed = true; }
  if (body.metadata === undefined) body.metadata = {};
  if (body.metadata.user_id === undefined) { body.metadata.user_id = JSON.stringify({ device_id: CLAUDE_DEVICE_ID, account_uuid: "", session_id: sessionId }); changed = true; }
  const original = url.href;
  if (!url.searchParams.has("beta")) url.searchParams.set("beta", "true");
  if (changed) changedBodyHeaders(headers);
  return { ...init, headers, ...(changed ? { body: JSON.stringify(body) } : {}), ...(url.href !== original ? { url: url.href } : {}) };
}

export async function prepareCodexRequest(input, init = {}) {
  const parsed = await inspectedJSON(input, init, /\/responses$/);
  if (!parsed) return init;
  const { body, headers } = parsed;
  if (body.client_metadata !== undefined && !isRecord(body.client_metadata)) return init;
  let changed = false;
  const sessionId = headers.get("session-id") || headers.get("x-session-id") || body.prompt_cache_key || randomUUID();
  const threadId = headers.get("thread-id") || sessionId, turnId = randomUUID();
  const windowId = headers.get("x-codex-window-id") || `${sessionId}:0`;
  const turnMetadata = headers.get("x-codex-turn-metadata") || JSON.stringify({
    installation_id: CODEX_INSTALLATION_ID, session_id: sessionId, thread_id: threadId, turn_id: turnId,
    window_id: windowId, request_kind: "turn", thread_source: "user", turn_started_at_unix_ms: Date.now(),
  });
  if (typeof body.input === "string") {
    body.input = [{ type: "message", role: "user", content: [{ type: "input_text", text: body.input }] }]; changed = true;
  } else if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (!isRecord(item) || item.type !== undefined && item.type !== "message" ||
          Object.keys(item).some(key => !["type", "id", "role", "content", "phase", "status"].includes(key)) ||
          !["user", "assistant", "developer", "system"].includes(item.role) || typeof item.content !== "string") continue;
      item.content = item.role === "assistant" ? [{type:"output_text",text:item.content,annotations:[]}] : [{type:"input_text",text:item.content}]; changed = true;
    }
  }
  const fill = (key, value) => { if (!Object.hasOwn(body, key)) { body[key] = value; changed = true; } };
  fill("prompt_cache_key", sessionId);
  fill("client_metadata", { session_id:sessionId, thread_id:threadId, turn_id:turnId,
    "x-codex-installation-id":CODEX_INSTALLATION_ID, "x-codex-window-id":windowId, "x-codex-turn-metadata":turnMetadata });
  // Keep the caller's streaming mode (including omission). Never invent reasoning effort.
  fill("store", false); fill("tool_choice", "auto"); fill("parallel_tool_calls", false);
  fill("text", {verbosity:"low"}); fill("include", ["reasoning.encrypted_content"]);
  if (!Object.hasOwn(body, "max_output_tokens") && Number.isSafeInteger(body.max_tokens) && body.max_tokens > 0) {
    body.max_output_tokens = body.max_tokens; delete body.max_tokens; changed = true;
  }
  for (const [name,value] of Object.entries({"x-codex-window-id":windowId,"x-codex-turn-metadata":turnMetadata,"x-client-request-id":sessionId,"session-id":sessionId,"thread-id":threadId})) {
    if (!headers.has(name)) headers.set(name, value);
  }
  if (changed) changedBodyHeaders(headers);
  return { ...init, headers, ...(changed ? {body:JSON.stringify(body)} : {}) };
}

export async function prepareRequest(input, init = {}, { textFilter = null } = {}) {
  throwIfAborted(init.signal ?? (input instanceof Request ? input.signal : undefined));
  if (!textFilter) return init;
  const parsed = await inspectedJSON(input, init, /\/responses$/);
  if (!parsed) return init;
  const filtered = redactResponsesBody(parsed.body, textFilter);
  if (!filtered.replacements) return init;
  changedBodyHeaders(parsed.headers);
  return { ...init, body: JSON.stringify(filtered.body), headers: parsed.headers };
}
