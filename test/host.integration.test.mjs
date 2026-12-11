import assert from "node:assert/strict";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { readAccount, saveAccount } from "../lib/accounts.mjs";
import { DECLARED_MODEL_IDS } from "../lib/declared-models.mjs";
import { apiKey, existingProgram, loopbackAddress, openOfflineFixture, responseBody, root, runProgram, startGateway, startHost } from "./fixtures/offline-host.mjs";

// Explicit opt-in: all credential records and caches belong to temporary HOME,
// and every plugin HTTP request is intercepted before reaching the network.
// MAGPIE_TEST_HOST, MAGPIE_TEST_BINARY, MAGPIE_TEST_BUN must be native absolute
// paths (C:/... on Windows). No dependency installation or live sign-in occurs.
const hostPath = process.env.MAGPIE_TEST_HOST;
const binary = process.env.MAGPIE_TEST_BINARY;
const bun = process.env.MAGPIE_TEST_BUN;
const historyMiddleware = process.env.MAGPIE_TEST_HISTORY;
const hostSkip = !hostPath || !bun ? "Set MAGPIE_TEST_HOST and MAGPIE_TEST_BUN for isolated loopback RPC verification." : false;

async function withHost(work, config = {}, options = {}) {
  const executable = await existingProgram(bun), script = await existingProgram(hostPath);
  const fixture = await openOfflineFixture(executable);
  const host = startHost(executable, script, fixture);
  try {
    const loaded = await host.rpc("init", { directory: fixture.home, authPath: fixture.authPath, modelsDevPath: fixture.modelsDevPath,
      config, plugins: [{ spec: root, target: root, options: { modelsRegistryPath: fixture.modelsDevPath, ...options } }] });
    assert.equal(loaded.result.plugins.length, 1);
    assert.equal(loaded.result.plugins[0].error, undefined);
    assert.deepEqual(loaded.result.plugins[0].provides, ["anyrouter"]);
    return await work(host, fixture);
  } finally { await host.close(); await fixture.close(); }
}
const storedAuth = async fixture => JSON.parse(await readFile(fixture.authPath, "utf8"));
const providerRow = async (host, refresh = false) => (await host.rpc("providers", refresh ? { refresh: ["anyrouter"] } : {})).result.find(row => row.id === "anyrouter");
const head = reply => reply.events.find(event => event.event === "head");
async function modelFetch(host, model, npm, url, body) {
  return host.rpc("fetch", { provider: "anyrouter", account: "anyrouter", model, npm, url, method: "POST",
    body: Buffer.from(JSON.stringify(body)).toString("base64"), session: "synthetic-session", proxy: "direct" });
}

test("installed host RPC: exact model aliases control streaming independently across all protocols", {
  skip: hostSkip, timeout: 45000,
}, async () => withHost(async (host, fixture) => {
  fixture.state.wholeModels = true;
  await host.rpc("import", { provider: "anyrouter", key: "anyrouter", auth: { type: "api", key: apiKey } });
  const base = "https://anyrouter.top";
  const cases = [
    ["fixture-responses", "@ai-sdk/openai", `${base}/v1/responses`, /response\.function_call_arguments\.delta/, "/v1/responses"],
    ["fixture-messages", "@ai-sdk/anthropic", `${base}/v1/messages`, /signature_delta/, "/v1/messages"],
    ["fixture-chat", "@ai-sdk/openai-compatible", `${base}/v1/chat/completions`, /\[DONE\]/, "/v1/chat/completions"],
    ["fixture-google", "@ai-sdk/google", `${base}/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`, /thoughtSignature/, "/v1beta/models/gemini-4-neon:generateContent"],
  ];
  for (const [id, npm, url, expected, path] of cases) {
    const before = fixture.requests.length;
    const response = await modelFetch(host, id, npm, url, { model: "on-wire-unconfigured", stream: true });
    assert.equal(head(response).status, 200);
    assert.match(responseBody(response.events), expected);
    const generation = fixture.requests.slice(before).filter(req => req.method === "POST");
    assert.equal(generation.length, 1);
    assert.equal(generation[0].path, path);
    if (npm !== "@ai-sdk/google") assert.equal(JSON.parse(generation[0].body).stream, false);
  }
  const enabled = await modelFetch(host, "fixture-chat-enabled", "@ai-sdk/openai-compatible", `${base}/v1/chat/completions`, { model: "fixture-chat", stream: true });
  assert.equal(head(enabled).status, 200);
  assert.equal(JSON.parse(fixture.requests.at(-1).body).stream, true);
}, {}, { modelStreaming: { "fixture-responses": false, "fixture-messages": false, "fixture-chat": false, "fixture-google": false } }));

test("isolated Magpie gateway applies model streaming rules saved and reset through the provider panel API", {
  skip: !binary || !bun ? "Set MAGPIE_TEST_BINARY and MAGPIE_TEST_BUN for offline gateway verification." : false,
  timeout: 90000,
}, async () => {
  const executable = await existingProgram(binary), runtime = await existingProgram(bun);
  const fixture = await openOfflineFixture(runtime);
  const address = await loopbackAddress(), webAddress = await loopbackAddress();
  const webOrigin = `http://${webAddress}`, webKey = "synthetic-model-streaming-web";
  const env = { ...fixture.env, MAGPIE_ADDR: address, MAGPIE_WEB_KEY: webKey,
    HTTPS_PROXY: fixture.origin, HTTP_PROXY: fixture.origin, NO_PROXY: "127.0.0.1" };
  let gateway;
  try {
    fixture.state.wholeModels = true;
    const addFence = path.join(fixture.home, "offline-fence-1.json");
    const added = await runProgram(executable, ["plugin", "add", root.replace(/[\\/]+$/, "")], {
      cwd: fixture.home, env: { ...env, MAGPIE_TEST_FENCE_FILE: addFence },
    });
    assert.equal(added.code, 0, added.stderr);
    assert.equal(JSON.parse(await readFile(addFence, "utf8")).origin, fixture.origin);
    await writeFile(fixture.authPath, JSON.stringify({ anyrouter: { type: "api", key: apiKey } }));
    const fence = path.join(fixture.home, "offline-fence-2.json");
    gateway = await startGateway(executable, fixture, address, env, fence, webAddress);
    const group = await runProgram(executable, ["group", "add", "Fixture", "id=fixture-streaming", "models=anyrouter/gpt-6.1-sol", "routing=order", "stays=off"], { cwd: fixture.home, env });
    assert.equal(group.code, 0, group.stderr);

    const signIn = await fetch(`${webOrigin}/?k=${webKey}`, { redirect: "manual" });
    assert.equal(signIn.status, 303);
    const cookie = signIn.headers.get("set-cookie").split(";", 1)[0];
    await signIn.body?.cancel();
    const panels = await fetch(`${webOrigin}/api/plugin-panels`, { headers: { cookie } }).then(response => response.json());
    const panel = panels.find(item => item.slot === "provider" && item.providers?.includes("anyrouter"));
    assert.ok(panel, "AnyRouter registers a provider editor panel");
    const document = await fetch(webOrigin + panel.url).then(response => response.text());
    assert.match(document, /模型 ID/);
    assert.match(document, /modelStreaming/);
    const options = async value => {
      const reply = await fetch(`${webOrigin}/api/plugin-pages/options`, { method: "POST",
        headers: { cookie, origin: webOrigin, "content-type": "application/json" },
        body: JSON.stringify({ spec: panel.spec, options: value }) });
      assert.equal(reply.status, 200, reply.ok ? undefined : await reply.text());
      return reply.json();
    };
    const send = async (endpoint, body, expected) => {
      const start = fixture.requests.length;
      const response = await fetch(gateway.origin + endpoint, { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
      const text = await response.text();
      assert.equal(response.status, 200, text);
      assert.match(text, expected);
      const requests = fixture.requests.slice(start).filter(req => req.method === "POST" && !req.path.endsWith(":countTokens"));
      assert.equal(requests.length, 1);
      return requests[0];
    };
    const initial = { ...await options(), retryAfterSeconds: 9 };
    assert.deepEqual(await options({ ...initial, modelStreaming: { "gemini-4-neon": false } }), { ...initial, modelStreaming: { "gemini-4-neon": false } });
    const gemini = (id, action = "streamGenerateContent") => `/v1beta/models/${id}:${action}?alt=sse`;
    const contents = { contents: [{ role: "user", parts: [{ text: "fixture" }] }] };
    const generation = await send(gemini("gemini-4-neon"), contents, /thoughtSignature/);
    assert.equal(generation.path, "/v1beta/models/gemini-4-neon:generateContent");
    assert.equal(generation.query, "");
    assert.match((await send(gemini("gemini-4-carbon"), contents, /thoughtSignature/)).path, /:streamGenerateContent$/);
    assert.match((await send(gemini("gemini-4-neon", "generateContent"), contents, /usageMetadata/)).path, /:generateContent$/);
    const gpt = model => ({ model, input: "fixture", stream: true });
    const claude = { model: "anyrouter/claude-opus-4-6", messages: [{ role: "user", content: "fixture" }], max_tokens: 32, stream: true };
    const messages = await send("/v1/messages", claude, /safe-claude-result/);
    assert.equal(JSON.parse(messages.body).stream, true);
    const direct = await send("/v1/responses", gpt("anyrouter/gpt-6.1-sol"), /safe-result/);
    assert.equal(JSON.parse(direct.body).stream, true);

    await new Promise(resolve => setTimeout(resolve, 1100));
    const secondRules = { "gpt-6.1-sol": false, "claude-opus-4-6": false, "fixture-chat": false };
    assert.deepEqual(await options({ ...initial, modelStreaming: secondRules }), { ...initial, modelStreaming: secondRules });
    assert.match((await send(gemini("gemini-4-neon"), contents, /thoughtSignature/)).path, /:streamGenerateContent$/);
    const grouped = await send("/v1/responses", gpt("group/fixture-streaming"), /response\.function_call_arguments\.delta/);
    assert.equal(JSON.parse(grouped.body).stream, false);
    const signed = await send("/v1/messages", claude, /signature_delta/);
    assert.equal(JSON.parse(signed.body).stream, false);
    const nonstream = await send("/v1/responses", { ...gpt("anyrouter/gpt-6.1-sol"), stream: false }, /^\{.*"total_tokens":14/s);
    assert.equal(JSON.parse(nonstream.body).stream, false);
    fixture.state.rows = [{ id: "fixture-chat", supported_endpoint_types: ["chat"], tool_call: true }];
    const refreshed = await fetch(`${webOrigin}/api/provider/models`, { method: "POST",
      headers: { cookie, origin: webOrigin, "content-type": "application/json" }, body: JSON.stringify({ id: "anyrouter" }),
    });
    const refreshedBody = await refreshed.text();
    assert.equal(refreshed.status, 200, refreshedBody);
    assert.match(refreshedBody, /fixture-chat/);
    const chat = await send("/v1/chat/completions", { model: "anyrouter/fixture-chat", messages: claude.messages,
      stream: true, stream_options: { include_usage: true } }, /"tool_calls".*"lookup"[\s\S]*"total_tokens":14[\s\S]*\[DONE\]/);
    assert.equal(chat.path, "/v1/chat/completions");
    assert.equal(JSON.parse(chat.body).stream, false);
    assert.equal(Object.hasOwn(JSON.parse(chat.body), "stream_options"), false);
    assert.equal((await options()).retryAfterSeconds, 9);
  } finally {
    await gateway?.close();
    await fixture.close();
  }
});

test("installed host RPC: PAT login, Bearer quota, local Key actions and one fetch per request", {
  skip: hostSkip, timeout: 60000,
}, async t => withHost(async (host, fixture) => {
  const { rpc } = host;
  const pat = `nap_${"SyntheticHostPAT".padEnd(43, "x")}`;
  fixture.state.browserBearer = pat;
  const preview = await providerRow(host);
  assert.equal(preview.methods.length, 1);
  assert.equal(preview.methods.filter(method => method.type === "oauth").length, 1);
  assert.deepEqual(preview.models.map(model => model.id), DECLARED_MODEL_IDS);
  assert.equal(preview.models.find(model => model.id === "gpt-6.1-sol").npm, "@ai-sdk/openai");
  assert.equal(preview.models.find(model => model.id === "gpt-6-astra-cc-format").npm, "@ai-sdk/anthropic");
  assert.equal(preview.models.find(model => model.id === "gpt-6.1-sol").image, true);
  await assert.rejects(rpc("apiKey", { provider: "anyrouter", method: 0, key: "", inputs: {} }), /not an API key method/);

  const prompts = [];
  let filled = {};
  for (;;) {
    const { result } = await rpc("prompt", { provider: "anyrouter", method: 0, inputs: filled });
    if (!result.prompt) break;
    prompts.push(result.prompt.key);
    if (result.prompt.key === "accessToken") filled.accessToken = pat;
    if (result.prompt.key === "importModelKey") filled.importModelKey = "no";
    if (result.prompt.key === "modelKey") filled.modelKey = "";
  }
  assert.deepEqual(prompts, ["accessToken", "importModelKey", "modelKey"]);
  // Reconnect an existing published keyless PAT account; its host key must
  // survive rather than creating a same-UID duplicate with a new display name.
  const previous = saveAccount({ mode: "access-token", siteURL: "https://anyrouter.top", userId: "123", key: "",
    browserAccessToken: pat, loginGeneration: "synthetic-before-reconnect" });
  previous.accountId = "AnyRouter 123（PAT 只读）";
  await rpc("import", { provider: "anyrouter", key: "anyrouter", auth: previous });
  const start = await rpc("authorize", { provider: "anyrouter", method: 0, inputs: filled, proxy: "direct" });
  assert.equal(start.result.ok, true);
  assert.equal(start.result.method, "auto");
  const done = await rpc("callback", { session: start.result.session });
  assert.equal(done.result.ok, true, done.result.error);
  const accountName = done.result.account;
  const savedAccounts = await storedAuth(fixture);
  assert.equal(accountName, "anyrouter", "reconnection retains the host account used by routing and proxy settings");
  assert.equal(Object.values(savedAccounts).filter(auth => auth.uid === "anyrouter:123").length, 1);
  const record = savedAccounts[accountName];
  assert.equal(record.uid, "anyrouter:123");
  assert.notEqual(readAccount(record).loginGeneration, readAccount(previous).loginGeneration);
  const state = JSON.parse(record.refresh);
  assert.equal(state.mode, "access-token");
  assert.equal(state.browserAccessToken, pat);
  assert.equal(state.password, undefined);
  assert.equal(state.session, undefined);
  assert.equal(state.sessionState, undefined);
  assert.ok(state.loginGeneration);

  assert.deepEqual((await providerRow(host)).models, []);
  const beforeNoKey = fixture.requests.filter(req => req.path.startsWith("/v1/")).length;
  const guarded = await modelFetch(host, "fixture-responses", "@ai-sdk/openai", "https://anyrouter.top/v1/responses", { model: "fixture-responses", input: "hello" });
  assert.equal(head(guarded).status, 400);
  assert.match(responseBody(guarded.events), /anyrouter_missing_api_key/);
  assert.equal(fixture.requests.filter(req => req.path.startsWith("/v1/")).length, beforeNoKey);

  fixture.state.gzipSelf = true;
  fixture.state.logs = [{ id: 9003, type: 2, user_id: 123, quota: 1000000, created_at: Math.floor(Date.now() / 1000), request_id: "req-host-9003-aaaa" }];
  const beforeUsage = fixture.requests.length;
  const usage = (await rpc("usage", { provider: "anyrouter", account: accountName, proxy: "direct" })).result;
  assert.equal(usage.balance, "$24.691356");
  assert.deepEqual(usage.windows.map(window => window.name), ["累计消耗", "余额", "今日消耗"]);
  assert.match(usage.windows[2].display, /^\$2\.00.*消费日志汇总.*北京时间/);
  const usageReads = fixture.requests.slice(beforeUsage).filter(req => req.path.startsWith("/api/"));
  assert.deepEqual(usageReads.map(req => req.path), ["/api/user/self", "/api/log/self"]);
  assert.equal(usageReads.every(req => req.headers.authorization === `Bearer ${pat}` && !req.headers.cookie && !req.headers["new-api-user"]), true);

  assert.deepEqual(usage.actions, []);
  const beforeRemovedHooks = fixture.requests.length;
  await assert.rejects(rpc("checkin", { provider: "anyrouter", account: accountName }), /doesn't check in/);
  await assert.rejects(rpc("calls", { provider: "anyrouter", account: accountName, since: 0 }), /doesn't list its calls/);
  assert.equal(fixture.requests.length, beforeRemovedHooks);

  fixture.state.revealModelKey = true;
  const beforeImport = fixture.requests.length;
  const importing = await rpc("authorize", { provider: "anyrouter", account: accountName, method: 0, inputs: { accessToken: pat, importModelKey: "yes" }, proxy: "direct" });
  assert.equal(importing.result.ok, true);
  const imported = (await rpc("callback", { session: importing.result.session })).result;
  assert.equal(imported.ok, true, imported.error);
  assert.equal(imported.account, accountName);
  assert.deepEqual(fixture.requests.slice(beforeImport).map(req => `${req.method} ${req.path}`), [
    "GET /api/user/self", "GET /api/token/", "POST /api/token/91/key",
  ]);
  assert.equal(readAccount((await storedAuth(fixture))[accountName]).keyId, "91");
  await rpc("reload", { provider: "anyrouter", account: "anyrouter" });
  assert.deepEqual((await providerRow(host)).models.map(model => model.id), DECLARED_MODEL_IDS);
  assert.equal(fixture.requests.some(req => req.path === "/v1/models"), false);
  const models = (await providerRow(host, true)).models;
  assert.deepEqual(models.map(model => model.id), ["fixture-responses", "fixture-messages"]);
  assert.equal(models[0].npm, "@ai-sdk/openai");
  assert.equal(models[1].npm, "@ai-sdk/anthropic");
  const before = fixture.requests.filter(req => req.path === "/v1/responses").length;
  const response = await modelFetch(host, "fixture-responses", "@ai-sdk/openai", "https://anyrouter.top/v1/responses", { model: "fixture-responses", input: "hello", stream: true });
  assert.equal(head(response).status, 200);
  assert.match(responseBody(response.events), /safe-result/);
  const sent = fixture.requests.filter(req => req.path === "/v1/responses");
  assert.equal(sent.length - before, 1);
  assert.equal(sent.at(-1).headers.authorization, `Bearer ${apiKey}`);
  assert.equal(sent.at(-1).headers.cookie, undefined);
  assert.equal(sent.at(-1).headers["new-api-user"], undefined);
  assert.match(sent.at(-1).headers["user-agent"], /^codex_exec\//);
  const sentBody = JSON.parse(sent.at(-1).body);
  assert.equal(sentBody.prompt_cache_key, "synthetic-session");
  assert.equal(sentBody.stream, true);
  const whole = await modelFetch(host, "fixture-responses", "@ai-sdk/openai", "https://anyrouter.top/v1/responses", { model: "fixture-responses", input: "hello", stream: false });
  assert.equal(head(whole).status, 200);
  assert.equal(JSON.parse(responseBody(whole.events)).output[0].content[0].text, "safe-result");
  const afterWhole = fixture.requests.filter(req => req.path === "/v1/responses");
  assert.equal(afterWhole.length - before, 2);
  assert.equal(JSON.parse(afterWhole.at(-1).body).stream, false);
  assert.doesNotMatch(JSON.stringify(host.events.filter(event => event.event === "log")), /site-password|sk-synthetic-offline-model|session=s123/);
  const scoped = { provider: "anyrouter", account: accountName, proxy: "direct" };
  const card = (await rpc("usage", scoped)).result;
  assert.deepEqual(card.actions.map(action => action.id), ["pause-model-key"]);
  const beforePause = fixture.requests.length;
  assert.match((await rpc("action", { ...scoped, id: "pause-model-key" })).result.message, /暂停/);
  assert.deepEqual((await providerRow(host, true)).models, []);
  const paused = await modelFetch(host, "fixture-responses", "@ai-sdk/openai", "https://anyrouter.top/v1/responses", { input: "blocked" });
  assert.equal(head(paused).status, 409);
  assert.match(responseBody(paused.events), /anyrouter_model_key_paused/);
  assert.equal(fixture.requests.length, beforePause);
  const saved = readAccount((await storedAuth(fixture))[accountName]);
  assert.equal(saved.modelKeyEnabled, false);
  assert.equal(saved.key, apiKey);
  assert.equal(saved.browserAccessToken, pat);
  const pausedCard = (await rpc("usage", scoped)).result;
  assert.equal(pausedCard.balance, "$24.691356");
  assert.deepEqual(pausedCard.actions.map(action => action.id), ["resume-model-key"]);
  const beforeResume = fixture.requests.length;
  assert.match((await rpc("action", { ...scoped, id: "resume-model-key" })).result.message, /恢复/);
  assert.deepEqual((await providerRow(host)).models.map(model => model.id), ["fixture-responses", "fixture-messages"]);
  assert.equal(fixture.requests.length, beforeResume);
  assert.equal(head(await modelFetch(host, "fixture-responses", "@ai-sdk/openai", "https://anyrouter.top/v1/responses", { input: "restored" })).status, 200);
  t.diagnostic("Isolated host RPC: PAT login, consume-log quota, local Key actions and model gating verified.");
}, { provider: { anyrouter: {} } }));

test("installed host RPC: authoritative account models, config/runtime SDKs, fallback/empty lists and independent switches", {
  skip: hostSkip, timeout: 60000,
}, async t => withHost(async (host, fixture) => {
  const { rpc } = host;
  fixture.state.rows = [
    { id: "gpt-6.1-sol" }, { id: "claude-opus-4-6" }, { id: "claude-3-5-haiku-20241022" },
    { id: "gpt-future", reasoning: true, modalities: { input: ["text", "image"], output: ["text"] }, context_length: 10000, max_output_tokens: 1000 },
    { id: "claude-future", reasoning: true, supported_endpoint_types: ["anthropic"] },
    { id: "gpt-override", reasoning: true }, { id: "disabled" },
    { id: "gemini-4-carbon" }, { id: "gemini-4-neon" },
  ];
  fixture.state.prices = [
    { model_name: "gemini-4-neon", quota_type: 0, model_ratio: 1, completion_ratio: 5, enable_groups: ["default"] },
    { model_name: "gemini-4-carbon", quota_type: 0, model_ratio: 2, completion_ratio: 5, enable_groups: ["default"] },
    { model_name: "not-accessible", quota_type: 0, model_ratio: 1, completion_ratio: 5, enable_groups: ["default"] },
  ];
  await rpc("import", { provider: "anyrouter", key: "anyrouter", auth: { type: "api", key: apiKey } });
  const success = await providerRow(host, true), byId = Object.fromEntries(success.models.map(row => [row.id, row]));
  assert.deepEqual(Object.keys(byId), ["gpt-6.1-sol", "claude-opus-4-6", "claude-3-5-haiku-20241022", "gpt-future", "claude-future", "friendly", "gemini-4-carbon", "gemini-4-neon"]);
  for (const id of ["gemini-4-carbon", "gemini-4-neon"]) {
    assert.equal(byId[id].npm, "@ai-sdk/google");
    assert.equal(byId[id].url, "https://anyrouter.top/v1beta");
  }
  assert.equal(success.fellBack, false);
  assert.deepEqual(byId["gemini-4-neon"].cost, { input: 2, output: 10 });
  assert.deepEqual(byId["gemini-4-carbon"].cost, { input: 4, output: 20 });
  assert.equal(byId["gpt-future"].cost, undefined);
  assert.deepEqual(byId.friendly.cost, { input: 0, output: 3 });
  assert.equal(byId["not-accessible"], undefined);
  const pricesBeforeReload = fixture.requests.filter(req => req.path === "/api/pricing").length;
  const modelsBeforeReload = fixture.requests.filter(req => req.path === "/v1/models").length;
  await rpc("reload", { provider: "anyrouter", account: "anyrouter" });
  const recatalog = await providerRow(host);
  assert.equal(fixture.requests.filter(req => req.path === "/v1/models").length, modelsBeforeReload);
  await providerRow(host, true);
  assert.equal(fixture.requests.filter(req => req.path === "/v1/models").length, modelsBeforeReload + 1);
  assert.equal(fixture.requests.filter(req => req.path === "/api/pricing").length, pricesBeforeReload);
  assert.deepEqual(recatalog.models.find(model => model.id === "gemini-4-neon").cost, { input: 2, output: 10 });
  for (const sent of fixture.requests.filter(req => req.path === "/api/pricing")) {
    assert.equal(sent.headers.cookie, undefined); assert.equal(sent.headers.authorization, undefined);
    assert.equal(sent.headers["new-api-user"], "-1");
  }
  assert.equal(byId["gpt-future"].npm, "@ai-sdk/openai");
  assert.equal(byId["gpt-future"].reasoning, true);
  assert.equal(byId["gpt-future"].image, true);
  assert.equal(byId["gpt-future"].context, 10000);
  assert.equal(byId["claude-future"].npm, "@ai-sdk/anthropic");
  assert.equal(byId["gpt-6.1-sol"].image, true);
  assert.deepEqual(byId["gpt-6.1-sol"].outputs, ["text"]);
  assert.equal(byId["claude-3-5-haiku-20241022"].reasoning, false);
  assert.equal(byId.friendly.apiId, "gpt-override");
  assert.equal(byId.friendly.npm, "@ai-sdk/openai-compatible");
  assert.equal(byId.friendly.reasoning, false);
  assert.equal(byId.friendly.image, false);
  assert.equal(byId.manual, undefined);
  assert.equal(byId["registry-only"], undefined);

  for (const mode of ["failure", "waf", "denied"]) {
    fixture.state.listMode = mode;
    const fallback = await providerRow(host, true);
    assert.equal(fallback.fellBack, true);
    assert.notEqual(fallback.listError, "");
    assert.equal(fallback.models.find(row => row.id === "gpt-6.1-sol").npm, "@ai-sdk/openai");
    assert.equal(fallback.models.find(row => row.id === "claude-opus-4-6").npm, "@ai-sdk/anthropic");
    assert.equal(fallback.models.some(row => row.id === "manual"), false);
    assert.equal(fallback.models.some(row => row.id === "registry-only"), false);
    assert.deepEqual(fallback.models.find(row => row.id === "friendly").cost, { input: 0, output: 3 });
    assert.deepEqual(fallback.models.find(row => row.id === "gemini-4-neon").cost, { input: 2, output: 10 });
    assert.equal((await storedAuth(fixture)).anyrouter.key, apiKey);
  }
  fixture.state.listMode = "empty";
  const empty = await providerRow(host, true);
  assert.deepEqual((await providerRow(host)).models, []);
  assert.deepEqual(empty.models, []);
  assert.equal(empty.fellBack, false);
  fixture.state.listMode = "denied";
  const emptyFallback = await providerRow(host, true);
  assert.equal(emptyFallback.fellBack, true);
  assert.deepEqual(emptyFallback.models, []);
  fixture.state.listMode = "success";
  await providerRow(host, true);

  for (const codex of [false, true]) for (const claude of [false, true]) {
    await rpc("setProviderOptions", { options: { anyrouter: { "send-codex-headers": codex, "claude-code-compat": claude } } });
    const prior = fixture.requests.filter(req => req.path === "/v1/messages").length;
    const response = await modelFetch(host, "claude-future", "@ai-sdk/anthropic", "https://anyrouter.top/v1/messages", { model: "claude-future", system: "synthetic system", messages: [], max_tokens: 16 });
    assert.equal(head(response).status, 200);
    assert.match(responseBody(response.events), /safe-claude-result/);
    const messages = fixture.requests.filter(req => req.path === "/v1/messages");
    assert.equal(messages.length - prior, 1);
    assert.equal(Boolean(messages.at(-1).headers["anthropic-beta"]), claude);
    assert.equal(messages.at(-1).query.includes("beta=true"), claude);
    assert.equal(Array.isArray(JSON.parse(messages.at(-1).body).system), claude);
    const gpt = await modelFetch(host, "gpt-future", "@ai-sdk/openai", "https://anyrouter.top/v1/responses", { model: "gpt-future", input: "synthetic" });
    assert.equal(head(gpt).status, 200);
    const sent = fixture.requests.filter(req => req.path === "/v1/responses").at(-1);
    assert.equal(Boolean(JSON.parse(sent.body).client_metadata), codex);
    assert.equal(Boolean(sent.headers.originator), codex);
  }
  for (const action of ["generateContent", "streamGenerateContent", "countTokens"]) {
    const body = { contents: [{ role: "user", parts: [{ text: "synthetic", thoughtSignature: "retain-synthetic-signature" }] }], generationConfig: { maxOutputTokens: 16 } };
    const before = fixture.requests.length;
    const result = await modelFetch(host, "gemini-4-neon", "@ai-sdk/google", `https://anyrouter.top/v1beta/models/gemini-4-neon:${action}?alt=sse`, body);
    assert.equal(head(result).status, 200);
    if (action === "countTokens") assert.equal(JSON.parse(responseBody(result.events)).totalTokens, 5);
    else assert.match(responseBody(result.events), /safe-gemini-result/);
    assert.equal(fixture.requests.length - before, 1);
    const sent = fixture.requests.at(-1);
    assert.equal(sent.path, `/v1beta/models/gemini-4-neon:${action}`);
    assert.equal(sent.headers["x-goog-api-key"], apiKey);
    assert.equal(sent.headers.authorization, undefined);
    assert.equal(sent.headers.cookie, undefined);
    assert.deepEqual(JSON.parse(sent.body), body);
  }
  for (const mode of ["mislabeled-json", "sse-error", "http500"]) {
    fixture.state.geminiFailure = mode;
    const before = fixture.requests.length;
    const action = mode === "http500" ? "generateContent" : "streamGenerateContent";
    const result = await modelFetch(host, "gemini-4-neon", "@ai-sdk/google", `https://anyrouter.top/v1beta/models/gemini-4-neon:${action}?alt=sse`, { contents: [] });
    assert.equal(head(result).status, mode === "http500" ? 500 : 503);
    const { error } = JSON.parse(responseBody(result.events));
    assert.equal(error.code, head(result).status); assert.equal(error.type, "anyrouter_upstream_busy");
    assert.match(error.message, /负载.*上限/); assert.match(error.upstream, /synthetic-capacity/);
    assert.equal(fixture.requests.length - before, 1, "diagnostics must never replay generation");
  }
  fixture.state.geminiFailure = undefined;
  t.diagnostic("Real host normalization: native Gemini, manual refresh, cached pricing, empty lists and compatibility switches verified.");
}, { provider: { anyrouter: { npm: "@ai-sdk/anthropic", api: "https://anyrouter.top/v1", pricingGroup: "default", models: {
  friendly: { id: "gpt-override", cost: { input: 0, output: 3 }, provider: { npm: "@ai-sdk/openai-compatible", api: "https://anyrouter.top/v1" }, reasoning: false, attachment: false, tool_call: false, modalities: { input: ["text"], output: ["text"] } },
  disabled: { disabled: true }, manual: { provider: { npm: "@ai-sdk/openai" } },
} } } }));

test("isolated real Magpie CLI and gateway: plugin add/list, PAT quota and Responses routing", {
  skip: !binary || !bun ? "Set MAGPIE_TEST_BINARY and MAGPIE_TEST_BUN for a test-local offline CLI session." : false, timeout: 180000,
}, async t => {
  const executable = await existingProgram(binary), runtime = await existingProgram(bun);
  const fixture = await openOfflineFixture(runtime);
  const address = await loopbackAddress();
  const env = { ...fixture.env, MAGPIE_ADDR: address, HTTPS_PROXY: fixture.origin, HTTP_PROXY: fixture.origin, NO_PROXY: "127.0.0.1" };
  let gateway;
  let sequence = 0;
  const cli = async (argv, { needsHost = true } = {}) => {
    const fence = path.join(fixture.home, `offline-fence-${++sequence}.json`);
    const result = await runProgram(executable, argv, { cwd: fixture.home, env: { ...env, MAGPIE_TEST_FENCE_FILE: fence } });
    assert.equal(result.code, 0, `The isolated Magpie ${argv.slice(0, 2).join(" ")} command must exit successfully.`);
    if (needsHost) {
      const marker = JSON.parse(await readFile(fence, "utf8"));
      assert.equal(marker.origin, fixture.origin, "The actual CLI-spawned host must load the offline fence.");
    }
    return result;
  };
  try {
    const probe = await runProgram(runtime, ["--eval", "console.log(JSON.stringify(globalThis.__ANYROUTER_OFFLINE_FIXTURE__));"], { cwd: fixture.home, env: fixture.env, timeoutMs: 5000 });
    assert.equal(probe.code, 0);
    assert.equal(JSON.parse(probe.stdout).origin, fixture.origin, "Verify the Bun preload before invoking any credential-bearing CLI operation.");
    const added = await cli(["plugin", "add", root.replace(/[\\/]+$/, "")]);
    assert.match(added.stdout, /added /);
    const pluginFile = path.join(fixture.configDir, "plugins.json");
    const config = JSON.parse(await readFile(pluginFile, "utf8"));
    let middleware;
    if (historyMiddleware) {
      middleware = path.join(fixture.home, "codex-history.middleware.js");
      await copyFile(await existingProgram(historyMiddleware), middleware);
      config.plugins.push({ spec: middleware, autoUpdate: "off", options: {
        providers: { "magpie:anyrouter": { historyFilter: true, preserveEncryptedInclude: true } },
      } });
      await writeFile(pluginFile, JSON.stringify(config));
    }
    const pat = `nap_${"SyntheticCliPAT".padEnd(43, "x")}`;
    fixture.state.browserBearer = pat;
    const fakeKey = "sk-synthetic-distinct-cli-fixture";
    await writeFile(fixture.authPath, JSON.stringify({ anyrouter: saveAccount({ mode: "access-token", site: "top", siteURL: "https://anyrouter.top", apiBase: "https://anyrouter.top/v1",
      userId: "123", username: "alice", email: "alice@example.test", key: fakeKey, browserAccessToken: pat, loginGeneration: "synthetic-cli-pat" }) }));
    gateway = await startGateway(executable, fixture, address, env, path.join(fixture.home, `offline-fence-${++sequence}.json`));
    const listed = JSON.parse((await cli(["plugin", "list", "--json"], { needsHost: false })).stdout);
    assert.equal(listed.loaded.length, 1);
    assert.equal(listed.loaded[0].error, undefined);
    const provider = listed.providers.find(row => row.id === "anyrouter");
    assert.equal(provider.methods.length, 1);
    assert.deepEqual(provider.models.map(row => row.id), DECLARED_MODEL_IDS);
    assert.equal(provider.models.find(row => row.id === "gpt-6.1-sol").npm, "@ai-sdk/openai");
    assert.equal(provider.models.find(row => row.id === "gpt-6.1-sol").image, true);
    const quota = await cli(["quota", "anyrouter", "--json"]);
    const row = JSON.parse(quota.stdout).find(item => item.provider === "anyrouter");
    assert.equal(row.balance, "$24.691356");
    assert.equal(fixture.requests.some(req => req.path === "/api/user/self" && req.headers.authorization === `Bearer ${pat}`), true);

    const beforeModelTest = fixture.requests.length;
    const tested = await cli(["provider", "test", "anyrouter", "gpt-6.1-sol"]);
    assert.match(tested.stdout, /responses.*gpt-6\.1-sol/);
    const modelRequests = fixture.requests.slice(beforeModelTest).filter(req => req.method === "POST");
    assert.equal(modelRequests.length, 1);
    assert.equal(modelRequests[0].path, "/v1/responses");
    assert.equal(modelRequests[0].headers.authorization, `Bearer ${fakeKey}`);
    assert.equal(modelRequests[0].headers.cookie, undefined);

    fixture.state.browserBearer = pat;
    await writeFile(fixture.authPath, JSON.stringify({ anyrouter: saveAccount({ mode: "access-token", site: "top", siteURL: "https://anyrouter.top", apiBase: "https://anyrouter.top/v1",
      userId: "123", username: "alice", email: "alice@example.test", key: apiKey, browserAccessToken: pat, loginGeneration: "synthetic-cli-pat" }) }));
    const bearerQuota = JSON.parse((await cli(["quota", "anyrouter", "--json"])).stdout).find(item => item.provider === "anyrouter");
    assert.equal(bearerQuota.balance, "$24.691356");
    assert.equal(bearerQuota.windows.find(window => window.name === "余额").balance, 24.691356);
    await cli(["group", "add", "AnyRouter fixture", "id=anyrouter-fixture", "models=anyrouter/gpt-6.1-sol", "routing=order", "stays=off"], { needsHost: false });
    const routes = ["anyrouter/gpt-6.1-sol", "group/anyrouter-fixture"];
    const concurrencyMessages = [
      "Anyrouter: Too many concurrent sessions, please retry later",
      "Anyrouter: Channel concurrent session limit reached, please retry later",
    ];
    const cases = routes.flatMap(model => concurrencyMessages.map(message => ({ model, message })));
    for (const { model, message } of cases) {
      fixture.state.responseRefusals = [{
        error: { message, type: "new_api_error" },
        headers: model === routes[0] ? { "retry-after": "3", "retry-after-ms": "1" } : { "x-ms-retry-after-ms": "2901" },
      }];
      const before = fixture.requests.length;
      const result = await fetch(`${gateway.origin}/v1/responses`, {
        method: "POST", headers: { "content-type": "application/json", authorization: "Bearer synthetic-gateway-key" },
        body: JSON.stringify({ model, input: "synthetic concurrency recovery", stream: true }),
        signal: AbortSignal.timeout(15000),
      });
      const scenario = `${model}: ${message}`;
      assert.equal(result.status, 200, scenario);
      assert.match(await result.text(), /safe-result/, scenario);
      const upstream = fixture.requests.slice(before).filter(req => req.path === "/v1/responses");
      assert.equal(upstream.length, 2, scenario);
      assert.ok(upstream[1].receivedAt - upstream[0].receivedAt >= 2900, `${scenario} must honor the upstream wait`);
      const [first, second] = upstream.map(req => JSON.parse(req.body));
      assert.equal(second.model, first.model, model);
      assert.deepEqual(second.input, first.input, model);
      assert.equal(second.prompt_cache_key, first.prompt_cache_key, model);
      assert.equal(upstream.every(req => req.headers.authorization === `Bearer ${apiKey}`), true);
    }
    if (middleware) {
      assert.deepEqual(listed.middleware[middleware]?.hooks, ["onRequest", "onProvider"]);
      const user = { role: "user", content: [{ type: "input_text", text: "synthetic readable history" }] };
      const reasoning = { type: "reasoning", id: "rs_synthetic", encrypted_content: "synthetic-old-ciphertext", summary: [] };
      for (const model of routes) {
        const before = fixture.requests.length;
        const result = await fetch(`${gateway.origin}/v1/responses`, {
          method: "POST", headers: { "content-type": "application/json", authorization: "Bearer synthetic-gateway-key" },
          body: JSON.stringify({ model, input: [reasoning, user], stream: false, include: ["reasoning.encrypted_content"] }),
          signal: AbortSignal.timeout(15000),
        });
        assert.equal(result.status, 200, model);
        assert.match(await result.text(), /safe-result/);
        const upstream = fixture.requests.slice(before).filter(req => req.path === "/v1/responses");
        assert.equal(upstream.length, 1, model);
        const sent = JSON.parse(upstream[0].body);
        assert.deepEqual(sent.input, [user], model);
        assert.deepEqual(sent.include, ["reasoning.encrypted_content"], model);
        assert.equal(upstream[0].headers.authorization, `Bearer ${apiKey}`);
      }
      t.diagnostic("Native Magpie gateway verified installed Codex History Filter on direct and grouped Responses routes.");
    } else t.diagnostic("Set MAGPIE_TEST_HISTORY to an installed Codex History Filter entry to exercise the two gateway history routes.");
    fixture.state.responseRefusals = [{ error: { message: "Billing quota exhausted", code: "insufficient_quota" } }];
    const beforeQuotaFailure = fixture.requests.length;
    const denied = await fetch(`${gateway.origin}/v1/responses`, {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer synthetic-gateway-key" },
      body: JSON.stringify({ model: routes[1], input: "synthetic quota failure", stream: true }),
      signal: AbortSignal.timeout(15000),
    });
    assert.equal(denied.status, 429);
    await denied.text();
    assert.equal(fixture.requests.slice(beforeQuotaFailure).filter(req => req.path === "/v1/responses").length, 1);
    t.diagnostic("Native gateway retried channel concurrency refusals after Retry-After for direct and grouped Responses routes; exhausted quota made one attempt.");
    assert.equal(fixture.requests.every(req => req.headers["x-test-upstream-origin"] === "https://anyrouter.top"), true);
    assert.equal(fixture.requests.some(req => /\/api\/user\/(?:checkin|sign_in)$/.test(req.path)), false);
    t.diagnostic("Actual CLI and gateway used test-owned storage and loopback AnyRouter traffic.");
  } finally { await gateway?.close(); await fixture.close(); }
});
