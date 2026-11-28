# 客户端设备令牌认证与 `/api/client/v1/*` 边界

在现有网页 Cookie + `/_session/<binding>` 隔离方案（[ADR 0014](0014-one-domain-isolated-assistant-instances.md)、[ADR 0015](0015-one-account-per-browser-profile.md)）之外，为原生客户端新增独立的设备令牌认证路径：Nginx 仅对 `/api/client/` 放行 `Authorization: Bearer <token>` 请求头（网页路由继续显式清除该头），`assistant-web` 提供 `/api/client/login`、`/api/client/logout`、`/api/client/devices` 与 `/api/client/v1/*` 分流入口。

登录成功后为当前设备签发一个长期有效的不透明随机 Bearer Token，服务端仅持久化令牌哈希与设备元信息（设备名、平台、最近活跃时间），不引入短期 Access Token + Refresh Token 轮换。令牌在以下任一事件发生时立即失效：用户在客户端登出、在设备列表中手动吊销单个设备、用户或管理员修改账号密码、管理员停用账号（后两者联动吊销该账号全部设备令牌并断开在途客户端事件流）。

## Considered Options

- **短期 JWT + Refresh Token 轮换**：对移动端断网重连与后台保活服务增加了并发刷新竞态与状态复杂度，且自托管个人助理场景下服务端本身有状态（`auth.db`），无需无状态 JWT。
- **复用网页 Cookie 登录态**：强绑定 `/_session/<binding>` 与浏览器重定向流程，不适合原生端后台服务、多设备独立吊销与单账号跨设备使用。

## Consequences

- `assistant-web` 需在 `auth.db` 中维护设备令牌表，并在 `/admin` 改密、停用账号等路径上同步清理对应用户的设备令牌。
- `/api/client/v1/*` 不暴露 `/admin` 管理后台能力，直接复用现有账号后端的 HTTP/SSE 路由路径与数据结构，仅额外新增设备管理接口（`/api/client/login`、`/logout`、`/devices`）与用户级聚合事件流 `GET /api/client/v1/events`。
