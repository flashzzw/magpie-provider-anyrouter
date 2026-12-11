import assert from "node:assert/strict";
import test from "node:test";
import { readAccount, saveAccount, patchAccountAuth } from "../lib/accounts.mjs";
import { createProvider } from "../lib/provider.mjs";

const origin = "https://anyrouter.top";
const time = Date.parse("2026-11-24T04:00:00Z");
const pat = `nap_${"SyntheticLifecycle".padEnd(43, "x")}`;
const account = (extra = {}) => ({
  mode: "access-token", site: "top", siteURL: origin, apiBase: `${origin}/v1`,
  userId: "123", username: "alice", key: "sk-synthetic-model", browserAccessToken: pat,
  loginGeneration: "synthetic-login-one", ...extra,
});
const profile = () => Response.json({ success: true, data: { id: 123, quota: 500000, used_quota: 0 } });
const logEmpty = () => Response.json({ success: true, data: { items: [], total: 0, page: 1, page_size: 100 } });
const pause = { id: "pause-model-key" }, resume = { id: "resume-model-key" };
const request = () => ({ method: "POST", body: JSON.stringify({ input: "hello" }) });
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

async function harness(steps = [], { extra = {}, saveError = false, cardActions = true } = {}) {
  let auth = saveAccount(account(extra), {}, time);
  const calls = [], writes = [];
  const hooks = await createProvider({ magpie: { cardActions }, client: { auth: { set: async ({ path, body }) => {
    assert.deepEqual(path, { id: "anyrouter" });
    writes.push(body);
    if (saveError) throw new Error("synthetic storage failure");
    auth = body;
  } } } }, {}, { now: () => time, fetchImpl: async (url, init) => {
    calls.push({ url: String(url), init });
    const step = steps.shift();
    assert.ok(step, `unexpected request: ${new URL(String(url)).pathname}`);
    return typeof step === "function" ? step(url, init) : step;
  } });
  return { hooks, calls, writes, getAuth: async () => auth, auth: () => auth, replace: value => { auth = value; } };
}

test("PAT Key is enabled by default and pauses and resumes locally without losing usage or credential", async () => {
  const h = await harness([profile(), logEmpty(), profile(), logEmpty(), Response.json({ output: [] })]);
  const { hooks, getAuth } = h;
  assert.equal(readAccount(h.auth()).modelKeyEnabled, true);
  const loader = await hooks.auth.loader(getAuth);
  const card = await hooks.auth.usage(getAuth);
  assert.equal(card.balance, "$1.00");
  assert.deepEqual(card.actions.map(action => action.id), [pause.id]);
  await hooks.auth.action(getAuth, {}, pause);
  assert.equal(h.auth().access, account().key);
  assert.equal(readAccount(h.auth()).browserAccessToken, pat);
  assert.deepEqual(await hooks.provider.models({}, { auth: h.auth(), refresh: true }), {});
  const paused = await loader.fetch(`${origin}/v1/responses`, request());
  assert.equal(paused.status, 409);
  assert.equal((await paused.json()).error.code, "anyrouter_model_key_paused");
  assert.equal(h.calls.length, 2);
  const pausedCard = await hooks.auth.usage(getAuth);
  assert.equal(pausedCard.balance, "$1.00");
  assert.deepEqual(pausedCard.actions.map(action => action.id), [resume.id]);
  await hooks.auth.action(getAuth, {}, resume);
  assert.equal(readAccount(h.auth()).modelKeyEnabled, true);
  assert.equal((await loader.fetch(`${origin}/v1/responses`, request())).status, 200);
  assert.deepEqual(h.calls.map(call => new URL(call.url).pathname), [
    "/api/user/self", "/api/log/self", "/api/user/self", "/api/log/self", "/v1/responses",
  ]);
  assert.equal(h.calls.at(-1).init.headers.get("authorization"), `Bearer ${account().key}`);
  assert.equal(h.writes.length, 2);
});

test("a pause reaches a previously loaded request before its outbound fetch", async () => {
  const h = await harness();
  const started = deferred(), release = deferred();
  let reads = 0;
  const loader = await h.hooks.auth.loader(async () => {
    if (++reads === 3) { started.resolve(); await release.promise; }
    return h.auth();
  });
  const response = loader.fetch(`${origin}/v1/responses`, request());
  await started.promise;
  await h.hooks.auth.action(h.getAuth, {}, pause);
  release.resolve();
  assert.equal((await (await response).json()).error.code, "anyrouter_model_key_paused");
  assert.equal(h.calls.length, 0);
});

test("a queued account action cannot overwrite a reconnected account or its host fields", async () => {
  const started = deferred(), release = deferred(), queued = deferred();
  const h = await harness([async () => { started.resolve(); await release.promise; return profile(); }, logEmpty()]);
  const usage = h.hooks.auth.usage(h.getAuth);
  await started.promise;
  const action = h.hooks.auth.action(async () => { const auth = h.auth(); queued.resolve(); return auth; }, {}, pause);
  const rejected = assert.rejects(action, { code: "anyrouter_account_changed" });
  await queued.promise;
  const replacement = saveAccount(account({ loginGeneration: "other-login" }), h.auth(), time);
  h.replace(replacement);
  release.resolve();
  await rejected;
  assert.match((await usage).error, /更新|变化/);
  assert.equal(h.auth(), replacement);
  assert.equal(h.writes.length, 0);
});

test("a failed local save makes one attempt and leaves the model Key enabled", async () => {
  const h = await harness([], { saveError: true });
  await assert.rejects(h.hooks.auth.action(h.getAuth, {}, pause), /模型 Key 状态保存失败/);
  assert.equal(h.writes.length, 1);
  assert.equal(h.calls.length, 0);
  assert.equal(readAccount(h.auth()).modelKeyEnabled, true);
});

test("queued toggles still apply in order when an intermediate save restores an earlier state", async () => {
  const h = await harness([], { extra: { modelKeyEnabled: true } });
  const gatedAction = (action) => {
    const queued = deferred(), started = deferred(), release = deferred();
    let reads = 0;
    const result = h.hooks.auth.action(async () => {
      if (++reads === 1) queued.resolve();
      if (reads === 2) { started.resolve(); await release.promise; }
      return h.auth();
    }, {}, action);
    return { queued, started, release, result };
  };
  const first = gatedAction(pause);
  await first.started.promise;
  const second = gatedAction(resume);
  await second.queued.promise;
  first.release.resolve();
  await second.started.promise;
  const third = gatedAction(pause);
  await third.queued.promise;
  second.release.resolve();
  third.release.resolve();
  await Promise.all([first.result, second.result, third.result]);
  assert.equal(readAccount(h.auth()).modelKeyEnabled, false);
  assert.equal(h.writes.length, 3);
  assert.equal(h.calls.length, 0);
});

test("pre-aborted account hooks reject without reading credentials, fetching or saving", async () => {
  const h = await harness(), controller = new AbortController();
  const reason = new Error("synthetic cancelled before credential read");
  controller.abort(reason);
  let reads = 0;
  const getAuth = async () => { reads++; return h.auth(); };
  await assert.rejects(h.hooks.auth.action(getAuth, {}, { ...pause, signal: controller.signal }), error => error === reason);
  await assert.rejects(h.hooks.auth.usage(getAuth, {}, { signal: controller.signal }), error => error === reason);
  assert.equal(reads, 0);
  assert.equal(h.calls.length, 0);
  assert.equal(h.writes.length, 0);
});

test("a keyless account keeps its usage card and offers no model Key action", async () => {
  const h = await harness([profile(), logEmpty()], { extra: { key: "" } });
  const usage = await h.hooks.auth.usage(h.getAuth);
  assert.equal(usage.balance, "$1.00");
  assert.equal(usage.actions, undefined);
  await assert.rejects(h.hooks.auth.action(h.getAuth, {}, pause));
  assert.equal(h.writes.length, 0);
});

test("patching model Key state preserves host fields and unknown refresh fields", () => {
  const original = { ...saveAccount(account({ futureConsoleSetting: { keep: true } }), {}, time), metadata: { owner: "host", extra: { preserve: true } }, hostExtension: "latest", accountId: "custom-display" };
  const updated = patchAccountAuth(original, { modelKeyEnabled: false }, time);
  assert.deepEqual(updated.metadata, original.metadata);
  assert.equal(updated.hostExtension, "latest");
  assert.equal(updated.accountId, "custom-display");
  assert.deepEqual(JSON.parse(updated.refresh).futureConsoleSetting, { keep: true });
  assert.equal(readAccount(updated).modelKeyEnabled, false);
  assert.equal(readAccount(updated).browserAccessToken, pat);
});
