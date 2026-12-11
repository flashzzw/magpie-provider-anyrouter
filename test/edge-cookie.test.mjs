import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { createSiteClient } from "../lib/site-client.mjs";
import { createProvider } from "../lib/provider.mjs";
import { saveAccount } from "../lib/accounts.mjs";

const origin = "https://anyrouter.top";
const start = Date.parse("2026-12-04T12:00:00+08:00");
const pat = `nap_${"SyntheticEdgeCookie".padEnd(43, "x")}`;
const account = { mode: "access-token", siteURL: origin, userId: "41", browserAccessToken: pat, key: "sk-synthetic-edge-model" };
const profile = headers => Response.json({ success: true, data: { id: 41, quota: 500000, used_quota: 0 } }, { headers });
const challenge = "<html><script>var arg1='0123456789abcdef0123456789abcdef01234567';</script></html>";

function checkedHeaders(url, init) {
  assert.equal(new URL(url).origin, origin);
  assert.equal(init.redirect, "manual");
  assert.equal(init.headers.get("authorization"), `Bearer ${pat}`);
  assert.equal(init.headers.get("new-api-user"), null);
}

test("CDN edge cookie accompanies the single gzip challenge retry but never another operation", async () => {
  const requests = [];
  const site = createSiteClient({ now: () => start, fetchImpl: async (url, init) => {
    checkedHeaders(url, init);
    requests.push({ method: init.method, cookie: init.headers.get("cookie") });
    if (requests.length === 1) {
      const headers = new Headers({ "content-type": "text/html", "x-tengine-error": "denied by http_custom" });
      headers.append("set-cookie", "cdn_sec_tc=synthetic-edge; Path=/; Secure; Max-Age=2");
      headers.append("set-cookie", "session=synthetic-login-never-forwarded; Path=/; Secure");
      headers.append("set-cookie", "new_api_refresh=synthetic-refresh-never-forwarded; Path=/; Secure");
      return new Response(gzipSync(challenge), { headers });
    }
    return profile();
  } });
  const result = await site.profile(account);
  assert.equal(result.user.quota, 500000);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].cookie, null);
  assert.match(requests[1].cookie ?? "", /(?:^|; )cdn_sec_tc=synthetic-edge(?:;|$)/);
  assert.doesNotMatch(requests[1].cookie, /synthetic-login|synthetic-refresh/);
  assert.ok(requests.every(request => request.method === "GET"));
  assert.doesNotMatch(JSON.stringify(result.account), /cdn_sec_tc|synthetic-login|synthetic-refresh/);
  assert.equal(result.account.session, "");
  assert.equal(result.account.sessionState, undefined);
  await site.self(account);
  assert.equal(requests[2].cookie, null, "each operation starts with a fresh jar");
});

test("CDN edge cookie honors deletion and fixed receipt-time expiration", async () => {
  let time = start;
  const cookies = [], responses = [
    "cdn_sec_tc=synthetic-first; Path=/; Secure; Max-Age=2",
    "cdn_sec_tc=; Path=/; Secure; Max-Age=0",
    "cdn_sec_tc=synthetic-second; Path=/; Secure; Max-Age=1",
  ];
  const site = createSiteClient({ now: () => time, fetchImpl: async (url, init) => {
    checkedHeaders(url, init);
    cookies.push(init.headers.get("cookie"));
    const value = responses.shift();
    return profile(value ? { "set-cookie": value } : undefined);
  } });
  const op = site.openSession(account);
  try {
    await op.self();
    time = start + 1999; await op.self();
    await op.self();
    time += 1000; await op.self();
    assert.deepEqual(cookies, [null, "cdn_sec_tc=synthetic-first", null, null]);
  } finally { op.close(); }
});

for (const [name, cookie, expected] of [
  ["same-origin scoped path", "cdn_sec_tc=synthetic-scoped; Path=/api/user; Secure", "cdn_sec_tc=synthetic-scoped"],
  ["foreign domain", "cdn_sec_tc=synthetic-foreign; Domain=elsewhere.invalid; Path=/; Secure", null],
  ["unrelated path", "cdn_sec_tc=synthetic-private; Path=/private; Secure", null],
  ["oversized value", `cdn_sec_tc=${"x".repeat(8193)}; Path=/; Secure`, null],
]) test(`CDN cookie ${name} preserves existing scope and size boundaries`, async () => {
  const cookies = [];
  const site = createSiteClient({ fetchImpl: async (url, init) => {
    checkedHeaders(url, init); cookies.push(init.headers.get("cookie"));
    return profile(cookies.length === 1 ? { "set-cookie": cookie } : undefined);
  } });
  const op = site.openSession(account);
  try {
    await op.self(); await op.self();
    assert.deepEqual(cookies, [null, expected]);
  } finally { op.close(); }
});

test("PAT usage keeps CDN cookies in its own operation and outside inference", async () => {
  const auth = saveAccount(account, {}, start);
  const requests = [];
  const hooks = await createProvider({}, {}, { now: () => start, fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    requests.push(path);
    if (path === "/v1/responses") {
      assert.equal(init.headers.get("authorization"), `Bearer ${account.key}`);
      assert.equal(init.headers.get("cookie"), null);
      return Response.json({ output: [] });
    }
    checkedHeaders(url, init);
    if (path === "/api/user/self") return profile({ "set-cookie": "cdn_sec_tc=synthetic-usage-edge; Path=/; Secure" });
    assert.equal(path, "/api/log/self");
    assert.equal(init.headers.get("cookie"), "cdn_sec_tc=synthetic-usage-edge");
    return Response.json({ success: true, data: { items: [], total: 0, page: 1, page_size: 100 } });
  } });
  const getAuth = async () => auth;
  const usage = await hooks.auth.usage(getAuth);
  assert.ok(usage.balance);
  assert.doesNotMatch(JSON.stringify(auth), /synthetic-usage-edge|cdn_sec_tc/);
  const model = await hooks.auth.loader(getAuth);
  assert.equal((await model.fetch(`${origin}/v1/responses`, { method: "POST", body: '{"model":"gpt-future","input":"synthetic"}' })).status, 200);
  assert.deepEqual(requests, ["/api/user/self", "/api/log/self", "/v1/responses"]);
});
