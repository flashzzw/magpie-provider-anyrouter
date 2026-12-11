# magpie-provider-anyrouter

面向 **Magpie** 的 AnyRouter（`https://anyrouter.top`）供应商插件，支持 **PAT 连接**、余额、累计及北京时间今日消耗、已有模型 API Key 导入，以及 Claude / GPT / Gemini 推理。

**当前主分支为 PAT-only 实现；0.3.0 起为 PAT-only 发布版。** OAuth/密码登录的完整实现保留在本地归档分支 `archive/oauth-login`，供未来上游行为变化时参考；本分支不再包含浏览器登录、密码登录或 RT 续期。

## 安装

### 从 GitHub 安装

```sh
magpie plugin add github:flashzzw/magpie-provider-anyrouter
magpie plugin login anyrouter
magpie quota anyrouter --json
```

### 本地源码

```sh
pnpm install --frozen-lockfile --ignore-scripts
magpie plugin add /absolute/path/to/magpie-provider-anyrouter
magpie plugin login anyrouter
magpie quota anyrouter --json
```

本地安装和 CI 可把 `--ignore-scripts` 作为预防性选项。项目与当前锁定的三个依赖 `tough-cookie@6.1.0`、`tldts@7.5.5`、`tldts-core@7.5.5` 都没有 `preinstall`、`install`、`postinstall` 或 `prepare`。这三个依赖的 `prepack` 用于打包，安装 npm registry 上已发布的归档时不会运行。

供应商 ID 为 `anyrouter`。运行时依赖 `tough-cookie` 6；[锁文件](<pnpm-lock.yaml>) 固定实际依赖。

## 登录

只有一个入口：**PAT 连接**。

- 必填：AnyRouter 控制台的 `nap_` 开头的个人访问令牌（PAT）。
- 可选：已有完整模型 API Key；或让插件按唯一候选导入已有 Key，或填写目标 Key ID 后读取。
- 不要求 UID；插件会用 PAT 访问官方 `/api/user/self`，以站点返回的 UID 校验身份。
- 不保存浏览器 Cookie、密码、OAuth 会话或 RT。

PAT 用于站点接口，模型 Key 用于推理和手动发现模型。仅连接 PAT 的账号仍可查余额和用量。

### PAT 权限

按 [New API 官方契约](<https://github.com/QuantumNous/new-api/blob/main/docs/authentication.md>) 和 [rc.52 路由 scope](<https://github.com/QuantumNous/new-api/blob/v1.0.0-rc.52/middleware/access_token_routes.go>)：

| 操作 | scope |
| --- | --- |
| 余额、累计消耗 | `profile:read` |
| 今日消耗 | `usage:read` |
| 读取已有模型 Key | `api_key:read` + `api_key:reveal` |

只查余额和累计消耗时可只授予 `profile:read`。PAT 到期后，请重新创建并连接。插件在核对当前 UID 和目标 Key 归属后读取一次完整 Key。

## 余额、用量与模型 Key

- 余额和累计消耗来自 `GET /api/user/self`，新鲜缓存为 15 秒；限流时最多展示 5 分钟内标明采样时间的历史数据，不作为当前余额使用。
- 今日消耗默认开启，使用有界 `GET /api/log/self` 消费日志汇总；关闭 `site-pat-today-spend` 后只显示余额和累计消耗。
- 用量查询沿用 Magpie 的刷新策略。带模型 Key 的 PAT 账号可在额度卡片上「暂停模型 Key」或「恢复模型 Key」。暂停会撤下该账号的模型并阻止新推理请求，查询额度仍可用。恢复时复用原 Key。操作仅保存在 Magpie 当前账号，无需 `api_key:write`。
- 限流时所有站点请求共享冷却；模型推理不受影响。验证码和限流错误同时识别 `message_key` 与 `message`；已知 edge Cookie 仅在单次站点操作内使用，不落盘、不进入模型请求。

## 模型与协议

- 模型 Key 不进入站点请求；PAT 不进入模型请求。
- Responses 使用 `@ai-sdk/openai`，Messages 使用 `@ai-sdk/anthropic`，Gemini 使用 `@ai-sdk/google`。
- 启动和后台刷新使用本地声明、用户配置或当前进程内该账号与 Key 上次成功的模型目录。只有在 Magpie 手动刷新模型时才读取 `/v1/models` 并补齐价格与元数据。成功的空目录会撤下该账号模型，失败沿用上次成功的目录并提示刷新失败。
- Codex 历史由独立的 [Codex History Filter](<https://github.com/magpie-community/plugins/blob/main/packages/codex-history/README.md>) 中间件处理。在该插件的 `providers["magpie:anyrouter"]` 设置中，`historyFilter: true` 启用处理，`preserveEncryptedInclude: true` 保留显式请求的新加密内容。AnyRouter 继续处理本地词表、客户端请求字段和协议适配。
- 模型请求只发往官方 `https://anyrouter.top` 及已识别路径；未知路径、外域、URL 凭据和重定向在发送前拒绝。
- 开启响应诊断时，AnyRouter 返回 HTTP 429 并提示 `Too many concurrent sessions` 或 `Channel concurrent session limit reached`，插件会标为短时限流并携带标准 `Retry-After`。插件优先采用上游等待提示，缺省等待由 `retryAfterSeconds` 设置，默认 10 秒。使用插件账号的直接请求和路由组由 Magpie 在其等待预算内重试，每次尝试各发送一次上游请求。使用同名手工 Key 供应商的路由需要选中插件供应商才能获得该诊断。

## 旧账号

本分支只接受 PAT 账号记录。旧 OAuth/密码、旧 `session`/`legacy-session` 记录会本地提示重新连接，不联网、不静默转成空账号。模型 Key-only 原生记录仍可用于推理，但没有站点能力。

OAuth/密码实现及迁移历史见归档分支 `archive/oauth-login`。

## 选项

在 Magpie 0.1.5560 的 AnyRouter 供应商编辑器打开「模型流式输出」，输入模型 ID 并点「添加规则」，再点「保存流式设置」。添加后默认关闭此模型的「让服务商流式返回回复」。例如添加并保存 `gemini-4-neon`，这个模型就向上游请求完整回复，Claude 和 GPT 继续跟随调用方设置。模型有别名时填 Magpie 中使用的模型 ID。开关打开或「恢复默认」后，该模型跟随调用方设置。

规则保存在插件包选项 `modelStreaming` 中，例如 `{"gemini-4-neon": false}`，适用于此插件下的所有账号。Magpie 保存后重载插件宿主。关闭上游流式后，调用方请求的流式格式会在完整回复到达后生成。响应体最多 32 MiB，读取期限为收到上游响应头后 15 秒。

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `site-pat-today-spend` | 开 | 用 PAT 查询北京时间今日消耗；需要 `usage:read` |
| `send-codex-headers` | 开 | Responses Codex 客户端头 |
| `claude-code-compat` | 开 | Messages Claude Code 兼容头 |
| `text-filter` | 开 | 本地词表替换 |
| `request-diagnostics` | 开 | 识别明确且尚未产生内容的上游错误，向 Magpie 标明短时并发限流 |

## 安全与验证

站点 origin 固定为 `https://anyrouter.top`。站点路由与模型路径使用白名单，站点 Cookie 只存在于当前操作的内存中。离线测试使用合成凭据和本地夹具。

维护中的契约见 [docs/specs/runtime-contracts.md](<docs/specs/runtime-contracts.md>)。
