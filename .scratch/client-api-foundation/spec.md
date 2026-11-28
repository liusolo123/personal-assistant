# 阶段 3A：原生客户端设备认证底座与聚合事件流

Status: ready-for-agent

## Problem Statement

当前个人助理仅支持网页端 Cookie 与 `/_session/<binding>` 页面绑定登录态，且反向代理对全部路由显式清除了 `Authorization` 请求头；同时，账号后端虽然已具备单会话 SSE 与目录 SSE，但缺少面向原生客户端的独立设备令牌认证、设备远程吊销以及带游标断线补推的用户级聚合事件流。因此，Android（Flutter）等原生客户端无法在不依赖浏览器会话的前提下安全登录、隔离访问个人数据、维持后台低功耗长连接并在断网重连后不遗漏主动通知。

## Solution

在共享入口层新增独立的客户端设备令牌认证路径 `/api/client/*`（仅对该前缀放行 `Authorization: Bearer <token>`），提供设备登录、登出与设备列表/远程吊销能力，并在鉴权通过后将 `/api/client/v1/*` 直接透传至对应账号的私有后端（显式拦截管理后台路径）。同时在账号后端新增用户级聚合事件流接口，聚合会话目录变更、主动通知推送与低频心跳，并支持基于通知序号游标的断线补推，为阶段 3B Android 原生端与后续 Mac 客户端提供稳定底座。

## User Stories

1. 作为个人助理用户，我希望在 Android 客户端输入账号密码与设备名称完成登录，从而获得专属于该设备的长期设备令牌，无需反复重新输入密码。
2. 作为个人助理用户，我希望同一账号可以在网页端和多台客户端设备同时在线，彼此登录态互不干扰。
3. 作为次账号用户（`lxy`），我希望也能登录客户端并使用自己的全部聊天、附件、定时任务与主动通知能力，且绝对无法访问主账号（`assistant`）的任何数据。
4. 作为主账号或次账号用户，我希望客户端接口无法访问管理后台接口，即使使用管理员账号的设备令牌也只能操作普通个人助理功能。
5. 作为个人助理用户，我希望在手机端设置页查看当前账号已登录的所有设备（设备名、平台、创建时间、最近活跃时间、是否当前设备），以便掌握账号登录情况。
6. 作为个人助理用户，我希望在客户端主动登出当前设备，或远程吊销其他已丢失/闲置的设备，使被吊销设备的令牌立即失效并断开其在线长连接。
7. 作为个人助理用户或管理员，我希望当账号密码被修改或账号被管理员停用时，该账号下全部设备令牌立即失效，且已建立的客户端聚合事件流与会话流立即被断开。
8. 作为个人助理用户，我希望客户端能通过 `/api/client/v1/*` 复用现有全部聊天、旁聊管理、附件上传下载、产出文件下载、模型切换、定时任务与通知已读接口，无需服务端维护两套重复业务逻辑。
9. 作为个人助理用户，我希望客户端只需维持一条用户级聚合事件流长连接，即可实时收到会话列表变化、模型策略更新、定时任务变更以及新的主动通知。
10. 作为个人助理用户，我希望客户端在电梯、切网或后台被系统回收后重连聚合事件流时，可以带上上次收到的通知游标，由服务端补推断线期间产生的新主动通知，避免漏提醒。
11. 作为个人助理用户，我希望聚合事件流在空闲期间定期发送极小的心跳帧，既能防止 Nginx 与移动运营商 NAT 超时断连，又不造成明显电量消耗。
12. 作为个人助理用户，我希望客户端登录接口具备与网页端一致的暴力破解限流保护，连续输错密码时返回明确限流提示与等待时间。
13. 作为个人助理用户，我希望在手机端上传图片或文档附件、删除附件原件或发送带附件消息时，不会因为没有浏览器 `Origin` 头而被同源校验误拦截。
14. 作为个人助理运维者，我希望网页端路由继续保持清空 `Authorization` 头与既有 Cookie 绑定机制，确保阶段 3A 上线对现有网页端零破坏。

## Implementation Decisions

### 1. 反向代理与入口边界（ADR 0037）
- 反向代理为 `/api/client/` 配置独立转发块：放行 `Authorization` 请求头，支持大附件上传（与现有上传上限一致），关闭缓冲与缓存，保持长连接读取超时（如 75 秒以上，配合后端 45 秒以内心跳）。
- 既有 `/` 网页转发块保持不变，继续显式清除 `Authorization` 请求头。

### 2. 设备令牌存储与生命周期（ADR 0037）
- 在共享入口认证存储中新增 `device_token` 表，存储以下字段：
  - `id`（UUID 主键，用于设备列表展示与按 ID 吊销）
  - `digest`（SHA-256 哈希，唯一索引；服务端永不持久化明文令牌）
  - `username`（外键关联 `account(username)`）
  - `device_name`（1–64 字符，客户端上报的可读设备名，如 `Xiaomi 13`）
  - `platform`（枚举：`android` / `ios` / `macos` / `other`）
  - `created_at`（签发时间戳）
  - `last_seen_at`（最近活跃时间戳，鉴权通过时按节流间隔更新，避免高频写锁）
- 令牌为 32 字节安全随机值的 `base64url` 编码（43 字符），长期有效，不采用短期 JWT + Refresh Token 轮换。
- 复用密码校验与并发/失败限流保护（同源 IP 失败窗口限流）。
- 吊销联动：
  - 修改账号密码（`setPassword`）与停用账号（`setAccess(..., "disable")`）在同一数据库事务中同步删除该账号全部 `device_token` 记录；
  - 入口层维护按令牌 `digest` 与按 `username` 索引的在线客户端流集合，任何单设备登出、单设备吊销、改密或停用操作均立即销毁对应在线长连接。

### 3. 客户端设备管理与转发接口（ADR 0037）
- `POST /api/client/login`：接收 JSON `{ username, password, deviceName, platform }`，校验账号已启用且密码正确后签发设备令牌，返回 `201` `{ token, device: { id, deviceName, platform, createdAt, lastSeenAt }, username }`。密码错误或账号被停用返回 `401`，触发限流返回 `429` 并带 `Retry-After`。
- `POST /api/client/logout`：校验 `Authorization: Bearer <token>` 后吊销当前设备令牌并断开当前设备的在途流，返回 `204`。
- `GET /api/client/devices`：校验 Bearer Token 后返回当前账号下全部已登录设备列表 `{ devices: [{ id, deviceName, platform, createdAt, lastSeenAt, current }] }`，不含任何令牌明文或哈希。
- `DELETE /api/client/devices/:id`：校验 Bearer Token 后仅允许删除归属于当前账号的指定设备记录并立即断开其在线流；设备不存在或属于其他账号时返回 `404`。
- `/api/client/v1/*`：
  - 必须携带有效 Bearer Token，否则返回 `401`；
  - 显式拒绝 `/api/client/v1/admin` 及 `/api/client/v1/admin/*`（返回 `403`）；
  - `GET /api/client/v1/session` 直接由入口层返回 `{ username, isAdmin: false, deviceId }`；
  - 其余路径将 `/api/client/v1` 前缀替换为 `/api` 后转发至该账号对应的私有 Unix Socket 后端（转发必要请求头，包括 `content-type`、`content-length`、`x-upload-request`、`x-filename`、`last-event-id` 等，同时保证模型策略已同步并登记流生命周期监听）。

### 4. 用户级聚合事件流与游标补推（ADR 0038）
- 在账号后端新增 `GET /api/events`（客户端通过 `GET /api/client/v1/events` 访问），采用 `text/event-stream`：
  - 支持通过查询参数 `?afterNotificationSeq=<seq>` 或标准请求头 `Last-Event-ID` 传入上次已处理的通知序号游标（非负整数）；
  - 建连时立即推送初始快照事件 `ready`，包含 `{ serverTime, latestNotificationSeq, unreadTotal, byThread, threads, models }`；
  - 若客户端提供了游标，紧接着按序号升序逐条补推所有 `seq > cursor` 的主动通知事件 `notification`（每条带 `id: <seq>` 与完整通知载荷 `{ seq, id, kind, title, body, threadId, requestId, jobId, createdAt, readAt }`）；
  - 建连期间实时订阅并推送：
    - `notification`：新产生的主动通知（带 `id: <seq>`，供客户端弹通知、更新游标并按 `jobId + scheduledFor/createdAt` 去重）
    - `notifications_summary`：未读数与按会话未读分布变更（如在网页端或其他端已读消隐红点）
    - `directory`：会话目录变化（新建、改名、归档、活跃状态变化）
    - `tasks`：定时任务变更（供客户端刷新本地 `AlarmManager` 闹钟镜像）
    - `models`：模型策略变更
  - 维持低频心跳帧（15s–30s，低于 Nginx 75s 超时）并在写缓冲超过 1 MB 或鉴权失效时主动断开。
- 主动通知记录在对外返回中附带单调递增序号 `seq`（源自现有 `notifications.seq` 主键），无需修改既有表结构即可实现稳定游标。

## Testing Decisions

- **测试原则**：仅通过 HTTP/SSE 外部接口测试可观测行为与隔离边界，不测试内部私有函数实现。
- **核心测试接缝**：复用既有双账号共享入口集成测试接缝（启动两个真实账号后端 Unix Socket + 共享入口监听 + 临时目录 SQLite），新增独立测试文件覆盖全部阶段 3A 行为：
  1. 设备登录成功、密码错误 `401`、停用账号 `401`、限流 `429`；
  2. 有效 Bearer Token 经 `/api/client/v1/*` 访问本账号聊天、附件上传/下载、定时任务、通知，且双账号严格隔离；
  3. `/api/client/v1/admin/*` 对主次账号均返回 `403`，网页路由不接受 Bearer Token；
  4. 设备列表查询、单设备远程吊销、当前设备登出均立即使令牌返回 `401` 并断开在途聚合事件流；
  5. 管理员修改密码或停用账号立即吊销该账号全部设备令牌并断开在途事件流，且不影响另一账号的设备令牌；
  6. `GET /api/client/v1/events` 的 `ready` 快照、实时 `notification`/`directory`/`tasks` 推送，以及断线后携带 `afterNotificationSeq` 或 `Last-Event-ID` 补推漏掉的通知且不重复推送旧通知。
- **回归验证**：运行全量 `npm run check` 与 `npm test`，确认既有网页端、管理后台与定时任务测试零回归。

## Out of Scope

- Android Flutter 客户端 UI、本地缓存、前台服务、精准闹钟与 Share Intent（属于阶段 3B）。
- 网页端管理已登录设备的 UI 页面（首版仅放于 App 设置页）。
- 实时语音 WebSocket 转发与音频编解码（属于阶段 4）。

## Further Notes

- 反向代理配置改动上线时需同步检查生产机 `/etc/nginx/sites-available/` 对应站点配置并执行 `nginx -t && systemctl reload nginx`。
- 生产发布严格遵守停服、双账号队列空闲复查、一致备份与 `sha256sum -c` 校验流程，并更新部署记录文档。
