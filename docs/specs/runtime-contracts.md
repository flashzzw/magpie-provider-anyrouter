# AnyRouter PAT-only executable contracts

Maintained specification for the PAT-only main branch. OAuth/密码/RT 的完整契约归档在 `archive/oauth-login`，不属于本分支的构建或发布。

## 1. Scope / Trigger

Credential storage, site HTTP, model transport, request/response transformation, and package validation cross layers. Changes must preserve explicit contracts, not only pass current fixtures. Site requests target only `https://anyrouter.top`; model requests use only model API keys.

## 2. Signatures

```js
readAccount(auth, provider = {}, now = Date.now())
saveAccount(account, previous = {}, now = Date.now())
patchAccountAuth(latest, patch, now = Date.now())
credentialSnapshot(auth)
createLoginMethods({site, now = Date.now})
createModelClient({fetchImpl, now, getConfig, option, retryAfterSeconds})(getAuth, provider)
createSiteClient({fetchImpl, timeoutMs, now}).openSession(account, {signal})
createAccountOperations({site, client, timeoutMs, now}).run(action, getAuth, provider, signal, work)
createCatalog({site, explicit, compatibility, fetchImpl, loadRegistry})(provider, account, {signal, refresh})
explainResponse(response, {retryAfterSeconds, signal, account, protocol})
verifyTokenCountResponse(response, {signal})
auth.action(getAuth, provider, {id, signal}) // pause-model-key | resume-model-key
prepareRequest(input, init, {textFilter})
formatUSD(integerQuota, positiveSafeIntegerRate)
```

Coordinator work receives `{account, auth, op, persist, check, scope, signal}`; `scope()` returns the accepted credential snapshot. Node minimum is 20.3.0 because cancellation combines signals with `AbortSignal.any`.

Commands:

```sh
pnpm test
pnpm run check:package
pnpm run check:pack
MAGPIE_TEST_HOST=/absolute/native/host.js MAGPIE_TEST_BINARY=/absolute/native/magpie MAGPIE_TEST_BUN=/absolute/native/bun pnpm run test:host
```

Only installed runtimes are used. Windows child-process variables use native absolute paths such as `C:/...`, not MSYS `/c/...` values.
Set `MAGPIE_TEST_HISTORY` to the installed `codex-history.middleware.js` entry to test direct provider and routing group requests through the native gateway. The integration tests use isolated storage and loopback fixtures.

## 3. Contracts

### Account and credential state

- Only PAT accounts (`mode:"access-token"`) have site capability. The PAT is stored in `browserAccessToken`; a model key is stored separately in host `key` or OAuth `access`.
- A native `type:"api"` record with a valid model key remains readable for inference and model billing compatibility.
- Old OAuth/password records, `session`/`legacy-session`, flat metadata and opaque system tokens are rejected locally with a reconnection message; they never become empty accounts or trigger a network request.
- New login gets a new `loginGeneration`. Persist may patch `modelKeyEnabled`, `username` and `email`. Cookie jars and retired login credentials stay out of saved state.
- Stored PAT accounts with a usable model Key default to enabled unless `modelKeyEnabled` is `false`. An action updates only the current account and retains the stored Key and PAT. A Keyless or native API account offers no Key action.
- `credentialSnapshot` protects queued work; host-only outer fields are preserved from the latest raw auth.
- Keyless PAT login retains the existing `AnyRouter <UID>（PAT 只读）` host account identity across reconnects. This stable identifier is not a capability restriction.

### Login

- The only visible method is `PAT 连接`, type `oauth` with `method:auto`, prompt order: `accessToken`, `importModelKey`, `modelKey`, `keyId`.
- The PAT must match `^nap_[A-Za-z0-9]{43}$`. The form supports optional expected UID, optional complete model key, unique-candidate import, or explicit Key ID import.
- Login opens the official `/api/user/self`, verifies the returned UID, optionally imports one complete Key, and saves the PAT account. No password, OAuth callback, Chromium window or RT is involved.

### Site HTTP and usage

- All site requests use Authorization Bearer PAT. No `New-Api-User`, browser Cookie or opaque-token fallback is sent.
- PAT routes are limited to `/api/user/self`, bounded same-day `/api/log/self` consumption queries, and explicit PAT Key import. The only approved POST reveals one existing Key after UID and ownership validation. Anonymous site reads are limited to `/api/pricing` and `/api/status`.
- All POSTs are single-shot. Only a known read-only `arg1` challenge may retry once; no remote JavaScript is executed.
- Site error messages collect only textual `message_key`, `message`, `error.message` and `msg`; objects and other values are ignored. Specific credential errors retain priority over incidental business-limit wording. No message field becomes executable source.
- PAT operations accept only `acw_tc`, `acw_sc__v2` and `cdn_sec_tc` edge cookies in their private in-memory jar. Domain/path, deletion, fixed receipt-time expiry and existing size limits remain enforced; jars are neither persisted nor reused across operations, and authentication cookies are excluded.
- Site 429 / explicit rate-limit responses share a bounded cooldown across console accounts and anonymous pricing; inference is not blocked.
- Account operations check cancellation before and after reading credentials. A cancelled preflight retains the caller's abort reason and performs zero site requests and saves.
- Usage samples are fresh for less than 15 seconds from self completion; at 15 seconds they require a new read. Credentials, daily option and Beijing date remain part of cache isolation. During cooldown, samples younger than five minutes may appear only as labeled historical text, without top-level or numeric routing balance.

### Model transport

- Model requests use only the model API key; PAT/Cookie/`New-Api-User` never enter model traffic.
- Loader blocks site-only accounts with `anyrouter_missing_api_key`, paused Keys with `anyrouter_model_key_paused`, and changed credentials with 409. It checks state again immediately before fetch and sends each valid request once.
- Model discovery asks the upstream only when `refresh === true` and inference is enabled. Successful directories, including empty ones, are cached in-process per account and Key. An ordinary listing reads the cache or local declarations and explicit config. Refresh failures preserve the last successful directory.
- Codex History Filter owns history portability. The provider applies the configured text filter and protocol fields while preserving middleware-processed history and explicit `include`.
- Responses, Messages and Gemini routes use their declared SDK/base and official model paths; unknown paths/origins and URL credentials are rejected before fetch.
- Bounded diagnostics may unwrap one outer array containing one explicit `error` object, including JSON delivered under SSE headers. Normal, nested and multi-element arrays, semantic output and business failures retain their original bytes during diagnosis. Existing 64 KiB/2-second JSON and 64 KiB/15-second SSE inspection limits, cancellation, pending-read replay and upstream wait precedence apply. The provider does not retry.
- Plugin package option `modelStreaming` maps exact model IDs to booleans for every account. `true` or no entry follows the caller. `false` converts streaming generation to one whole-response request. The Magpie-selected model ID takes precedence over the Gemini URL or the top-level JSON `model`. Gemini removes `alt` and uses `generateContent`. Messages, Responses and Chat set top-level `stream` to `false`, and Chat removes `stream_options`. An already non-streaming request bypasses adaptation.
- Diagnostics run before response adaptation. Upstream HTTP errors and their retry hints bypass success conversion. Adapted successes are read up to 32 MiB and within 15 seconds of the response headers, with caller cancellation propagated. Gemini restores SSE or a single-element JSON array for omitted `alt` or `alt=json`. Messages, Responses and Chat emit native SSE event sequences with semantic output, tools, signatures, citations, terminal state and usage. Malformed or unreadable successes produce a protocol-specific 502.
- An explicit HTTP 429 `Channel concurrent session limit reached` or `Too many concurrent sessions` error becomes a rate-limit diagnostic with redacted upstream detail and a standard `Retry-After`. Both phrases may carry the `AnyRouter:` prefix, the `, please retry later` suffix, and a request ID. A valid standard value takes priority, a millisecond hint rounds up to whole seconds, and `retryAfterSeconds` supplies the fallback. Magpie can retry direct and grouped plugin routes within its existing patience budget. Each provider fetch remains single-shot.

### Package and host

- The package entry is `index.mjs` with one provider id `anyrouter` and one PAT login method.
- The Magpie provider panel edits `modelStreaming` by model ID, merges edits into the current plugin options and clears individual rules on restore. Saving package options through the page bridge restarts the provider host.
- The package graph, published file list and no-network import are checked by `scripts/check-package.mjs`; the archive fixture separately checks copied dependencies and private-file exclusion.

## 4. Good / Base / Bad Cases

- Good: PAT self verifies UID, quota uses bounded consume logs, and a paused Key can be restored from the same account.
- Base: unconnected provider displays declarations; model-key-only native record has inference but no console capability; old OAuth record fails locally with no request.
- Bad: use a Cookie or opaque token after PAT rejection, send a model key to a site route, or import a Key without explicit consent.
