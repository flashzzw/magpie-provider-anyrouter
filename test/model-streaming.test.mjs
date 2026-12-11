import assert from "node:assert/strict";
import test from "node:test";
import { MODEL_HINT_HEADER } from "../lib/headers.mjs";
import { restoreStream } from "../lib/model-streaming.mjs";
import { createProvider } from "../lib/provider.mjs";
import { wholeReplies } from "./fixtures/whole-model-replies.mjs";

const origin = "https://anyrouter.top";
const chat = `${origin}/v1/chat/completions`;
const gemini = `${origin}/v1beta/models/gemini-4-neon:streamGenerateContent`;
const streamingHeaders = { "content-type": "text/event-stream" };

async function client(streaming, reply, diagnostics = true) {
  const calls = [];
  const provider = await createProvider({ magpie: { option: (_, key) => key === "request-diagnostics" && diagnostics } },
    { modelStreaming: streaming }, { fetchImpl: async (target, init) => {
      calls.push({ url: new URL(target instanceof Request ? target.url : target), init });
      return reply(target, init);
    } });
  return { ...await provider.auth.loader(async () => ({ type: "api", key: "sk-synthetic-streaming" })), calls };
}

const post = body => ({ method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json", accept: "text/event-stream" } });
const events = async response => (await response.text()).split("\n\n").filter(Boolean).map(frame => {
  const data = frame.split("\n").find(line => line.startsWith("data: ")).slice(6);
  return data === "[DONE]" ? data : JSON.parse(data);
});

test("native Gemini sends the signed request once and restores SSE or the JSON array", async () => {
  const { fetch, calls } = await client({ "gemini-4-neon": false }, () => Response.json(wholeReplies.gemini));
  const body = '{ "contents": [{ "parts": [{ "thoughtSignature": "Zml4dHVyZQ==" }] }] }';
  for (const alt of ["sse", "json", undefined]) {
    const response = await fetch(`${gemini}?key=fixture-gateway-key&extra=1${alt ? `&alt=${alt}` : ""}`, post(body));
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), alt === "sse" ? /^text\/event-stream/ : /^application\/json/);
    assert.deepEqual(await (alt === "sse" ? events(response) : response.json()), [wholeReplies.gemini]);
    const { url, init } = calls.at(-1);
    assert.equal(url.href, `${gemini.replace(":streamGenerateContent", ":generateContent")}?extra=1`);
    assert.equal(init.headers.get("accept"), "application/json");
    assert.equal(init.body, body);
  }
  assert.equal(calls.length, 3);
});

test("model matching and adaptation accept a UTF-8 JSON byte body", async () => {
  const { fetch, calls } = await client({ "gpt-fixture": false }, () => Response.json(wholeReplies.responses));
  const init = post({ model: "gpt-fixture", input: "夹具", stream: true });
  init.body = new TextEncoder().encode(init.body);
  const response = await fetch(`${origin}/v1/responses`, init);
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(calls[0].init.body), { model: "gpt-fixture", input: "夹具", stream: false });
  assert.equal((await events(response)).at(-1).type, "response.completed");
});

test("model aliases win over on-wire IDs and untouched requests preserve the caller's choice", async () => {
  const { fetch, calls } = await client({ "gemini-4-neon": false, "gemini-chat": false, on: true, ignored: "false" },
    () => Response.json(wholeReplies.chat));
  const body = { model: "gemini-chat", stream: true, stream_options: { include_usage: true } };
  for (const modelHint of ["on", "not-configured", "ignored"]) {
    const init = post(body);
    init.headers[MODEL_HINT_HEADER] = modelHint;
    assert.deepEqual(await (await fetch(chat, init)).json(), wholeReplies.chat);
    assert.equal(calls.at(-1).init.body, init.body);
    assert.equal(calls.at(-1).init.headers.has(MODEL_HINT_HEADER), false);
  }
  const alreadyWhole = post({ ...body, stream: false });
  assert.deepEqual(await (await fetch(chat, alreadyWhole)).json(), wholeReplies.chat);
  assert.equal(calls.at(-1).init.body, alreadyWhole.body);
  assert.equal(calls.length, 4);
});

test("Chat modifies only top-level streaming fields and restores tool deltas, usage and DONE", async () => {
  const { fetch, calls } = await client({ alias: false }, () => Response.json(wholeReplies.chat));
  const init = post(String.raw`{ "stream":null,"model":"upstream","str\u0065am": true,"stream_options":{"include_usage":true},"nested":{"stream":true,"stream_options":{},"opaque":9007199254740993},"text":"x, } : [ \"" }`);
  init.headers[MODEL_HINT_HEADER] = "alias";
  init.headers["content-length"] = String(init.body.length);
  const request = new Request(chat, init);
  const response = await fetch(request);
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  const sent = calls[0].init.body;
  assert.match(sent, /"opaque":9007199254740993/);
  const expected = JSON.parse(init.body);
  delete expected.stream_options;
  expected.stream = false;
  assert.deepEqual(JSON.parse(sent), expected);
  assert.equal(calls[0].init.headers.has("content-length"), false);
  const [chunk, end, usage, done] = await events(response);
  assert.deepEqual(chunk.choices[0].delta.tool_calls[0], { index: 0, ...wholeReplies.chat.choices[0].message.tool_calls[0] });
  assert.deepEqual(chunk.choices[0].delta.annotations, wholeReplies.chat.choices[0].message.annotations);
  assert.equal(end.choices[0].finish_reason, "tool_calls");
  assert.deepEqual(usage.usage, wholeReplies.chat.usage);
  assert.equal(done, "[DONE]");
});

test("Messages restores thinking signatures, citations, tool arguments, stop reason and usage", async () => {
  const { fetch, calls } = await client({ claude: false }, () => Response.json(wholeReplies.anthropic));
  const response = await fetch(`${origin}/v1/messages`, post({ model: "claude", stream: true }));
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(JSON.parse(calls[0].init.body).stream, false);
  const result = await events(response);
  const deltaOf = type => result.find(item => item.delta?.type === type).delta;
  assert.equal(deltaOf("signature_delta").signature, wholeReplies.anthropic.content[0].signature);
  assert.deepEqual(deltaOf("citations_delta").citation, wholeReplies.anthropic.content[1].citations[0]);
  assert.deepEqual(JSON.parse(deltaOf("input_json_delta").partial_json), wholeReplies.anthropic.content[2].input);
  assert.equal(result[0].type, "message_start");
  assert.deepEqual(result.at(-2).usage, wholeReplies.anthropic.usage);
  assert.equal(result.at(-2).delta.stop_reason, "tool_use");
  assert.equal(result.at(-1).type, "message_stop");
});

test("Responses streams ordered output items, tool arguments, annotations and the original terminal response", async () => {
  for (const status of ["completed", "incomplete", "failed"]) {
    const whole = { ...wholeReplies.responses, status };
    const { fetch, calls } = await client({ gpt: false }, () => Response.json(whole));
    const result = await events(await fetch(`${origin}/v1/responses`, post({ model: "gpt", stream: true })));
    assert.equal(calls.length, 1);
    assert.equal(JSON.parse(calls[0].init.body).stream, false);
    assert.deepEqual(result.map(item => item.sequence_number), result.map((_, index) => index));
    assert.equal(result.find(item => item.type === "response.function_call_arguments.delta").delta, whole.output[2].arguments);
    assert.deepEqual(result.find(item => item.type === "response.output_text.annotation.added").annotation, whole.output[1].content[0].annotations[0]);
    assert.equal(result.at(-1).type, `response.${status}`);
    assert.deepEqual(result.at(-1).response, whole);
  }
});

test("upstream errors retain Retry-After and unreadable successes return a protocol error", async () => {
  const { fetch, calls } = await client({ "gemini-4-neon": false }, (_target, init) => {
    const kind = JSON.parse(init.body).kind;
    if (kind === "limited") return Response.json({ error: { code: 429, message: "Too many requests", status: "RESOURCE_EXHAUSTED" } }, { status: 429, headers: { "retry-after": "9" } });
    if (kind === "oversized") return new Response(new Uint8Array(32 * 1024 * 1024 + 1));
    if (kind === "sse") return new Response("data: {}\n\n", { headers: streamingHeaders });
    return new Response(kind === "shape" ? "{}" : "not JSON");
  });
  const limited = await fetch(`${gemini}?alt=sse`, post({ kind: "limited" }));
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "9");
  for (const kind of ["oversized", "sse", "shape", "bad-json"]) {
    const response = await fetch(`${gemini}?alt=sse`, post({ kind }));
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error.status, "UNAVAILABLE");
  }
  assert.equal(calls.length, 5);
});

test("a stalled successful response hits the body deadline and caller cancellation reaches upstream", async () => {
  const stalled = new Response(new ReadableStream({ pull() { return new Promise(() => {}); } }));
  const timeout = await restoreStream(stalled, { protocol: "gemini", format: "sse", timeoutMs: 20 });
  assert.equal(timeout.status, 502);
  const controller = new AbortController();
  let receive, cancelled;
  const started = new Promise(resolve => { receive = resolve; });
  const { fetch, calls } = await client({ "gemini-4-neon": false }, (_target, init) => {
    assert.equal(init.signal, controller.signal);
    return new Response(new ReadableStream({ pull: receive, cancel() { cancelled = true; } }, { highWaterMark: 0 }));
  }, false);
  const pending = fetch(`${gemini}?alt=sse`, { ...post({ contents: [] }), signal: controller.signal });
  await started;
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(cancelled, true);
  assert.equal(calls.length, 1);
});
