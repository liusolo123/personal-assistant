# 国内 Android 无 GMS 主动推送双保险与免打扰策略

目标设备为国内 Android（无稳定 GMS，当前主力机为小米 13 / HyperOS），且需支持当日直接安装使用，决定不依赖 FCM 或厂商推送（MiPush 需资质审核与多厂商适配），采用以下双保险推送方案：

1. **轻量前台服务聚合长连接**：Android 端通过前台服务维持单路 `GET /api/client/v1/events` 聚合 SSE 连接（常驻低优先级静默通知，引导用户一次开启省电无限制与自启动，并在 App 设置内提供「实时后台连接」开关可随时关闭）。收到新的 `主动通知` 即弹高优先级系统通知，点击直达对应线程。
2. **本地精准闹钟镜像与去重**：同步用户的「直接提醒」及固定时间点定时任务到本地 `AlarmManager.setExactAndAllowWhileIdle`，即使断网或进程被杀也能准点弹出提醒；服务端推送与本地闹钟统一按 `jobId + scheduledAt` 去重，避免重复弹窗。
3. **客户端本地免打扰（DND）**：承接 [ADR 0034](0034-proactive-messages-and-notification-events.md)，在 App 本地提供可开关的免打扰时段配置；免打扰期间通知改为静默入栏（不响铃、不横幅弹窗），不拦截消息落库。

## Considered Options

- **仅本地闹钟 + WorkManager 周期轮询**：无常驻通知、几乎零耗电，但后台「助理执行」汇报与前台长回复完成会延迟 15 分钟以上（Doze 模式下更久），无法满足及时通知体验。
- **接入小米推送（MiPush）或 UnifiedPush**：省电且无常驻通知，但 MiPush 需开发者审核与绑定包名，且跨品牌不通用；UnifiedPush 仍需自建/维护额外中继服务，不适合当前单人自托管节奏。

## Consequences

- 服务端 `/api/client/v1/events` 需支持低频心跳（如 45–60s）与基于游标/通知 ID 的断线补推，确保弱网重连不漏通知。
- 客户端需在首次引导或设置页提供跳转小米 HyperOS 省电策略、自启动及精准闹钟权限的快捷入口。
