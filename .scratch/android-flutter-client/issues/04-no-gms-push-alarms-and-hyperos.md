# 04 无 GMS 主动推送双保险、免打扰与小米 HyperOS 适配

Status: done
Blocked by: 03

## Scope

按 [ADR 0038](../../docs/adr/0038-android-no-gms-proactive-push.md) 实现国内无 GMS 环境下的主动推送双保险、通知直达会话、本地免打扰与小米 13（HyperOS）后台权限引导。

## Deliverables

- 轻量前台服务聚合长连接（`push_service.dart`）：
  - 前台服务维持单路 `GET /api/client/v1/events` 长连接，持久化最后收到的通知 `seq` 游标并在重连时通过 `afterNotificationSeq` / `Last-Event-ID` 补推；
  - 收到新主动通知即弹出高优先级系统通知，点击经 `go_router` 直达 `/chat/:threadId` 并自动调用已读接口消隐红点；
  - 在 `SettingsPage` 提供「实时后台连接」开关可随时启停。
- 本地精准闹钟镜像与去重（`alarm_mirror.dart` + `ReminderReceiver.kt`）：
  - 同步 `GET /api/client/v1/tasks` 中的「直接提醒」与固定时间点定时任务到本地 `AlarmManager.setExactAndAllowWhileIdle`（收到 `tasks` 事件或打开 App 时刷新）；
  - 服务端推送与本地闹钟统一按 `jobId + scheduledAt` 去重，避免重复弹窗。
- 本地免打扰（DND）：
  - `SettingsPage` 提供免打扰时段开关与起止时间设置，免打扰期间通知静默入栏（不响铃、不横幅），不丢消息。
- 小米 HyperOS 权限引导（`MainActivity.kt` + `SettingsPage`）：
  - 提供一键跳转省电策略（无限制）、自启动管理、闹钟与提醒权限及通知权限的快捷入口与状态检查。

## Acceptance Criteria

1. 小米 13 切后台或锁屏状态下，触发定时任务汇报、直接提醒或长回复完成时可及时收到系统通知，点击直达对应会话并消除未读红点。
2. 断网或杀掉后台进程后，已同步的「直接提醒」仍由本地 `AlarmManager` 准点弹出，联网恢复后不与服务端通知双弹。
3. 免打扰时段内通知静默入栏；关闭「实时后台连接」开关后常驻通知消失且本地闹钟仍有效。
