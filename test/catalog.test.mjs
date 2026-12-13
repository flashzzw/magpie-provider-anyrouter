import assert from "node:assert/strict";
import test from "node:test";
import { createCatalog, buildCatalog, protocolForModel } from "../lib/catalog.mjs";
import { declaredModels, DECLARED_MODEL_IDS } from "../lib/declared-models.mjs";

const account = (extra = {}) => ({
  mode: "github",
  site: "top",
  siteURL: "https://anyrouter.top",
  apiBase: "https://anyrouter.top/v1",
  key: "model-key",
  hasModelKey: true,
  userId: "123",
  session: "session=site",
  ...extra
});

const provider = () => ({ id: "anyrouter", models: declaredModels() });

test("declared model catalog contains the 19 declared AnyRouter models with protocol-specific SDKs", () => {
  const models = declaredModels();
  assert.equal(Object.keys(models).length, 19);
  assert.deepEqual(Object.keys(models), DECLARED_MODEL_IDS);
  assert.equal(models["claude-opus-4-6"].limit.context, 500_000);
  assert.equal(models["claude-opus-4-6"].limit.output, 32_000);
  assert.equal(models["claude-opus-4-6"].api, undefined);
  assert.equal(models["gpt-5-codex"].api.npm, "@ai-sdk/openai");
  assert.equal(models["gpt-5-codex"].api.url, "https://anyrouter.top/v1");
  assert.equal(models["gemini-2.5-pro"].api.npm, "@ai-sdk/google");
  assert.equal(models["gpt-6-astra-cc-format"].api, undefined);
});

test("protocol mapping sends Claude to Messages, GPT to Responses and Gemini to native Google", () => {
  assert.equal(protocolForModel("claude-opus-4-6"), "anthropic");
  assert.equal(protocolForModel("gpt-6-astra-cc-format"), "anthropic");
  assert.equal(protocolForModel("gpt-5-codex"), "responses");
  assert.equal(protocolForModel("gemini-2.5-pro"), "gemini");
  assert.equal(protocolForModel("unknown-model"), "responses");
});

test("buildCatalog applies declared models, protocol SDKs and the single AnyRouter API base", () => {
  const rows = DECLARED_MODEL_IDS.map(id => ({ id }));
  const out = buildCatalog(rows, provider(), account(), {
    npm: "@ai-sdk/anthropic",
    api: "https://anyrouter.top/v1",
    models: {}
  });
  assert.equal(Object.keys(out).length, 19);
  for (const model of Object.values(out)) {
    assert.equal(model.api.url, model.api.npm === "@ai-sdk/google" ? "https://anyrouter.top/v1beta" : "https://anyrouter.top/v1");
  }
  assert.equal(out["claude-opus-4-6"].api.npm, "@ai-sdk/anthropic");
  assert.equal(out["claude-3-5-haiku-20241022"].api.npm, "@ai-sdk/anthropic");
  assert.equal(out["gpt-5-codex"].api.npm, "@ai-sdk/openai");
  assert.equal(out["gemini-2.5-pro"].api.npm, "@ai-sdk/google");
  assert.equal(out["gpt-6-astra-cc-format"].api.npm, "@ai-sdk/anthropic");
});

test("discovered gemini-4-neon-cc-format inherits gemini-4-neon limits while keeping Anthropic Messages", () => {
  const out = buildCatalog([{ id: "gemini-4-neon-cc-format" }], provider(), account());
  const row = out["gemini-4-neon-cc-format"];
  assert.equal(row.api.npm, "@ai-sdk/anthropic");
  assert.equal(row.api.url, "https://anyrouter.top/v1");
  assert.equal(row.limit.context, 1_048_576);
  assert.equal(row.limit.output, 65_536);
  assert.equal(row.capabilities.reasoning, true);
  assert.ok(row.name.includes("CC"));
});

test("explicit model overrides keep aliases, SDK, official base URL, headers and limits", () => {
  const explicit = {
    npm: "@ai-sdk/anthropic",
    api: "https://anyrouter.top/v1",
    models: {
      friendly: {
        id: "gpt-5-codex",
        name: "My model",
        provider: { npm: "@ai-sdk/openai-compatible", api: "https://anyrouter.top/v1" },
        headers: { "x-selected": "yes" },
        limit: { context: 1234 }
      }
    }
  };
  const out = buildCatalog([{ id: "gpt-5-codex" }], provider(), account(), explicit);
  assert.deepEqual(Object.keys(out), ["friendly"]);
  assert.equal(out.friendly.api.id, "gpt-5-codex");
  assert.equal(out.friendly.api.url, "https://anyrouter.top/v1");
  assert.equal(out.friendly.api.npm, "@ai-sdk/openai-compatible");
  assert.equal(out.friendly.limit.context, 1234);
  assert.equal(out.friendly.headers["x-selected"], "yes");
});

test("public pricing metadata never grants a model the account did not discover", () => {
  const out = buildCatalog([{ id: "gpt-5-codex" }], provider(), account(), { models: {} }, [
    { model_name: "pricing-only", limit: { context: 999 } }
  ]);
  assert.deepEqual(Object.keys(out), ["gpt-5-codex"]);
});

test("site-only accounts receive no inference catalog and make no network call", async () => {
  let calls = 0;
  const catalog = createCatalog({
    site: { request: async () => ({ data: [] }) },
    explicit: () => ({ models: {} }),
    compatibility: () => false,
    fetchImpl: async () => { calls++; throw new Error("no model key must not reach upstream"); },
    loadRegistry: async () => ({})
  });
  const out = await catalog(provider(), { hasModelKey: false, key: "", siteURL: "https://anyrouter.top" });
  assert.equal(calls, 0);
  assert.deepEqual(out, {}, "balance-only accounts must not advertise unusable models");
});

test("discovery uses the account model key and never adds registry-only models", async () => {
  const calls = [];
  const catalog = createCatalog({
    site: { request: async () => ({ data: [] }) },
    explicit: () => ({ models: {} }),
    compatibility: () => false,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return Response.json({ data: [
        { id: "gpt-5-codex", supported_endpoint_types: ["responses"] },
        { id: "claude-opus-4-6" }
      ] });
    },
    loadRegistry: async () => ({ openai: { models: { "registry-only": { reasoning: true } } } })
  });
  const out = await catalog(provider(), account(), { refresh: true });
  assert.deepEqual(Object.keys(out).sort(), ["claude-opus-4-6", "gpt-5-codex"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://anyrouter.top/v1/models");
  assert.equal(calls[0].init.headers.get("authorization"), "Bearer model-key");
  assert.equal(calls[0].init.headers.get("cookie"), null);
});

test("discovery failure falls back to the provider-declared models with a visible marker", async () => {
  const catalog = createCatalog({
    site: { request: async () => ({ data: [] }) },
    explicit: () => ({ models: {} }),
    compatibility: () => false,
    fetchImpl: async () => { throw new Error("offline"); },
    loadRegistry: async () => { throw new Error("offline registry"); }
  });
  const out = await catalog(provider(), account(), { refresh: true });
  assert.equal(Object.keys(out).length, 19);
  assert.equal(out[Symbol.for("magpie.fellBack")], true);
  assert.equal(out["claude-opus-4-6"].api.npm, "@ai-sdk/anthropic");
});

test("only explicit refresh discovers models and metadata, and caches even an empty list per login and Key", async () => {
  const requests = [];
  let rows = [{ id: "account-only" }];
  const catalog = createCatalog({
    site: { request: async () => { requests.push("pricing"); return { raw: '{"success":true,"data":[]}' }; } },
    loadRegistry: async () => { requests.push("registry"); return {}; },
    fetchImpl: async () => {
      requests.push("models");
      return rows === null ? Response.json({}, { status: 502 }) : Response.json({ data: rows });
    },
  });
  const saved = account({ mode: "access-token", loginGeneration: "old-login" });
  assert.deepEqual(Object.keys(await catalog(provider(), saved)), DECLARED_MODEL_IDS);
  assert.deepEqual(Object.keys(await catalog(provider(), saved, { refresh: false })), DECLARED_MODEL_IDS);
  assert.deepEqual(requests, []);
  assert.deepEqual(Object.keys(await catalog(provider(), saved, { refresh: true })), ["account-only"]);
  assert.deepEqual(requests, ["models", "registry", "pricing"]);
  assert.deepEqual(Object.keys(await catalog(provider(), saved)), ["account-only"]);
  for (const other of [{ key: "another-key" }, { loginGeneration: "other-login" }, { userId: "124" }]) {
    assert.deepEqual(Object.keys(await catalog(provider(), { ...saved, ...other })), DECLARED_MODEL_IDS);
  }
  assert.deepEqual(await catalog(provider(), { ...saved, modelKeyEnabled: false }, { refresh: true }), {});
  assert.equal(requests.length, 3);
  rows = null;
  const failed = await catalog(provider(), saved, { refresh: true });
  assert.deepEqual(Object.keys(failed), ["account-only"]);
  assert.equal(failed[Symbol.for("magpie.fellBack")], true);
  rows = [];
  assert.deepEqual(await catalog(provider(), saved, { refresh: true }), {});
  assert.deepEqual(await catalog(provider(), saved), {});
  assert.deepEqual(requests.slice(3), ["models", "models"]);
});
