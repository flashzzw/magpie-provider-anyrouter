# AnyRouter PAT-only provider: implementation contract

本文件描述 **PAT-only 主分支**的实际契约。OAuth/密码登录、独立浏览器回调与 RT 续期实现归档在 `archive/oauth-login`，不参与本分支的构建与发布。

## 1. 归属与边界

Magpie 负责账号文件、账号选择、路由／故障转移、并发上限、额度刷新和展示。插件只服务 `anyrouter`。站点 origin 固定为 `https://anyrouter.top`。

| 模块 | 职责 |
| --- | --- |
| [入口](<index.mjs>) | Magpie `{id, server}` 导出；组装 hooks |
| [provider](<lib/provider.mjs>) | 组装配置、选项、账号操作、catalog 与模型客户端 |
| [login methods](<lib/login-methods.mjs>) | 唯一 PAT 入口：提示、身份核验、可选模型 Key 导入与保存形状 |
| [accounts](<lib/accounts.mjs>) | schema 2 编解码、PAT 能力、UID 与凭据快照 |
| [account operations](<lib/account-operations.mjs>) | UID 队列、保存竞争保护、当前账号模型 Key 状态 |
| [site client](<lib/site-client.mjs>) | 站点传输、PAT 白名单、共享冷却、临时 WAF Cookie 与已有 Key 读取 |
| [site response](<lib/site-response.mjs>) | 有界 UTF-8/gzip 读取、SiteError、错误分类与固定 WAF 数学算法 |
| [model client](<lib/model-client.mjs>) | loader、模型目标/账号守卫、兼容预处理与单次 fetch |
| [usage](<lib/usage.mjs>) / [usage cache](<lib/usage-cache.mjs>) | 北京时间和消费日志汇总；短缓存与并发合并 |
| [catalog](<lib/catalog.mjs>) | 手动查目录、本地声明、按账号及 Key 缓存模型与价格 |
| [request](<lib/request.mjs>) / [response](<lib/response.mjs>) | 客户端兼容字段、词表、响应诊断与字节回放 |
| [safety](<lib/safety.mjs>) | origin／路径、ID／Key、deadline 和文本脱敏 |

KISS/YAGNI：只有一个登录入口，不保留 OAuth 工厂、事件总线或浏览器依赖。DRY：所有站点请求共用同一 Site Client；模型请求共用同一 Model Client。SOLID：登录、模型请求、站点解码和账号协调各自单一职责，通过明确函数/对象协作。

## 2. PAT 登录

唯一入口为 `PAT 连接`，返回 `method:auto`；没有密码、LinuxDO、GitHub 或原生 API-Key 登录入口。表单：

- `accessToken`：必须是 `nap_` 开头的 PAT。
- `importModelKey`：不自动导入 / 自动导入唯一候选 / 指定 Key ID。
- `modelKey`：可选已有完整模型 Key；与自动导入互斥。
- `keyId`：仅在指定导入时出现。

用 PAT 打开站点会话，访问 `/api/user/self` 核对 UID。可选读取本人一个完整模型 Key。结果保存为 schema 2 的 `mode:"access-token"`，PAT 和模型 Key 分别写入宿主凭据的对应字段。

站点请求仅接受 Authorization Bearer PAT；没有 Cookie、密码或旧系统令牌回退。旧 OAuth/密码、`session`/`legacy-session` 记录本地拒绝并提示重新连接。原生 `type:"api"` 模型 Key 记录仍可用于推理，但无站点能力。

## 3. 凭据与账号

保留外层 schema 2；每次新登录生成 `loginGeneration`。宿主模型 Key 保存在原生 `key` 或 OAuth 记录的 `access`。refresh 只保存 PAT 状态与业务字段，不保存 Cookie jar、密码、旧系统令牌或 OAuth 登录状态。

`modelKeyEnabled`、`username` 和 `email` 是允许写入的业务字段。旧账号有 Key 时默认启用。`auth.action` 用 UID 队列和凭据快照保护当前账号的保存。宿主存储以整条账号记录替换写入，队列的保护限于本插件当前进程。

## 4. 站点 HTTP 与额度

余额和累计消耗使用 `profile:read`，今日消耗使用 `usage:read` 并将消费日志限定在北京时间当天。由宿主发起额度读取，插件合并并发查询并保留短缓存。唯一批准的站点 POST 是读取已核对归属的完整模型 Key。

所有 POST 单次发送，不重放；只读 GET 仅对已知 `arg1` 挑战最多重试一次。未知挑战和 CAPTCHA 交还用户，不执行远端 JavaScript。站点 429/明确限流对所有控制台账号和匿名价格共享冷却；不阻断模型推理。错误分类合并已知文本字段 `message_key` 与 `message`，忽略非文本值，不让通用消息掩盖验证码或权限错误。PAT 操作内接收三种已知 edge Cookie，作用域与固定期限仍由唯一 Cookie 模块校验；操作结束丢弃，不持久化或跨账号共享。

## 5. 模型请求

模型请求只使用模型 Key，按协议选择 SDK 与官方路径。loader 对缺 Key 返回 `anyrouter_missing_api_key`，对暂停的 Key 返回 `anyrouter_model_key_paused`，发送前再次核对状态。账户变化返回 409，每次请求最多一次上游 fetch。Codex 历史由独立的 Codex History Filter 处理，供应商保留显式 `include`。

模型目录仅在宿主传入 `refresh: true` 时访问上游。进程内缓存按账号与 Key 隔离，保存上次成功结果，含空列表。无缓存时以本地声明与显式配置为准。

## 6. 验证

离线门禁覆盖 PAT 登录、余额与用量、Key 导入及本地启停、手动模型刷新、模型路由、请求与响应边界和安装包图。线上验证需要单独授权。归档分支保留 OAuth/密码历史的验证记录。
