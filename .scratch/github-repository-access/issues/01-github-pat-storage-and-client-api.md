# 01: 账号级 GitHub PAT 凭据存储、连通校验与客户端管理 API

**What to build:** 为单个用户提供账号级只读 Fine-grained PAT 的持久化存储、GitHub REST API 连通性校验与设备令牌客户端管理接口，使用户可以安全地保存、更换、测试并清除自己的 GitHub 访问凭据，同时在多账号共享入口下保持严格隔离与备份安全。

**Blocked by:** None (can start immediately)

**Status:** done

- [x] 每个账号的 GitHub PAT 以 `0600` 权限原子写入该账号数据目录内既有私有凭据隔离目录（`pi` 子目录），天然受现有生产备份 `--exclude=./pi` 规则保护；文件不存在或损坏时安全回退为未配置态，不阻断服务启动。
- [x] 提供只读 GitHub REST API 客户端封装，默认连接官方 API 并支持在最外层注入自定义 API 基址以便测试；单次上游请求硬超时 15 秒、不盲目重试，对 `401`/`403`/`404`/`422`/`429` 与网络超时映射为清晰脱敏的结构化错误，且绝不泄漏 Token 原文。
- [x] 提供状态查询接口，仅返回 `{ configured, updatedAt }`，在任何响应、日志或错误文本中均绝不回显 PAT 明文或前缀片段。
- [x] 提供保存/更换 PAT 接口：先校验非空并实时向 GitHub 验证连通性与拉取可访问仓库列表；验证通过则原子落盘并返回最新状态、可访问仓库列表及响应头中的 Token 过期时间（如有）；验证失败（如 `401` 或超时）拒绝覆盖既有有效凭据并返回明确错误码与原因。
- [x] 提供测试连接接口：使用已保存的 PAT 实时验证连通性，返回连通状态、检测时间、Token 过期时间（如 GitHub 返回）、可访问仓库列表（含仓库全名、默认分支、私有/公开标识、更新时间）或脱敏失败原因。
- [x] 提供清除 PAT 接口：幂等移除已保存凭据并恢复未配置态。
- [x] 以上接口通过共享入口的**设备令牌（Device Token）**路径向客户端透传，严格按账号隔离；**管理员（Administrator）**在管理后台与接口中均无法查看、使用或修改其他用户的 GitHub 凭据。
- [x] 服务端端到端测试（真实账号后端 + 共享入口设备令牌 + 本地假 GitHub REST 服务）完整覆盖保存/更换/测试/过期时间/无效拒覆/清除/永不回显、`0600` 权限落盘及双账号隔离。

## Comments

- 实现于 [github-store.ts](../../../src/main-thread/github-store.ts)、[github-client.ts](../../../src/main-thread/github-client.ts)、[github-access.ts](../../../src/main-thread/github-access.ts)，HTTP 路由在 [http.ts](../../../src/main-thread/http.ts) 的 `manageGitHub`，线程目录通过 `ThreadDirectory.github` 暴露；端到端测试见 [github.test.ts](../../../test/github.test.ts)。
- 凭据文件为 `<dataDir>/pi/github.json`（`0600`，`<dataDir>/pi` 为 `0700`），仅保存 `{ token, updatedAt }`；损坏或缺失时安全回退为未配置态。
- 账号后端接口契约（经共享入口自动透传为 `/api/client/v1/github*`）：
  - `GET /api/github` → `{ configured, updatedAt }`。
  - `PUT /api/github`，body `{ token: string }`：先用提交的 Token 调 GitHub 验证并拉取仓库列表，成功才原子落盘；失败不覆盖旧 Token。成功返回 `{ configured: true, updatedAt, tokenExpiresAt, repositories }`，失败返回 `{ code, error }`（`400` 格式错误、`401` Token 无效、`502` 上游失败/限流/超时）。
  - `POST /api/github/test` → `200 { ok: true, checkedAt, tokenExpiresAt, repositories, error: null }`；失败按错误码返回 `401`/`502`，body 为 `{ ok: false, checkedAt, tokenExpiresAt: null, repositories: [], error: { code, message } }`；未配置返回 `409`（`not_configured`）。
  - `DELETE /api/github` → `{ configured: false, updatedAt: null }`，幂等。
  - `repositories` 每项为 `{ fullName, defaultBranch, private, updatedAt }`，`updatedAt` 为 epoch 毫秒或 `null`，列表最多 100 条（GitHub `per_page=100`）。
- 上游请求固定 `Accept: application/vnd.github+json`、`X-GitHub-Api-Version: 2022-11-28`，单次硬超时 15 秒且不重试；Token 过期时间从 `github-authentication-token-expiration` 响应头解析。
- 测试接缝为 `ThreadDirectory.open({ githubApiBaseUrl })`，测试 harness 通过 `startSharedApp({ githubApiBaseUrl })` 指向本地假 GitHub REST 服务；`AGENTS.md` 凭据红线已补充 `pi/github.json`。
