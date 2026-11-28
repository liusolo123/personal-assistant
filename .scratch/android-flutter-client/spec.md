# 阶段 3B：Flutter Android 原生客户端

Status: done

## Problem Statement

阶段 3A 已在服务端与生产环境完成设备令牌认证（`/api/client/*`）与用户级聚合事件流（`GET /api/client/v1/events`）。用户仍缺少可在国内 Android（主力验证机小米 13 / HyperOS，无稳定 GMS）上日常使用的原生移动端 App，以实现流畅的原生聊天交互、系统分享接入以及锁屏/后台主动提醒触达。

## Solution

在当前仓库 `clients/android/` 子目录下构建 Flutter Android 客户端（包名 `top.liusolo.assistant`，最低 API 29，使用仓库外 `~/.pi/assistant-android-keystore.jks` 签名支持无缝覆盖安装），按 4 个独立可编译、可真机验收的垂直模块依次推进，每完成一个模块交由用户审查与真机验收后再进入下一模块。

## Implementation Decisions

### 技术选型
- **框架与目录**：Flutter（Android 优先），目录结构沿用 `common` / `models` / `states` / `routes` / `widgets` 分层，原生 Kotlin 代码仅保留在最小系统能力桥接层。
- **状态管理**：`provider` + `ChangeNotifier`（拆分为 `AuthState`、`SettingsState`、`DirectoryState`、`ChatState`）。
- **HTTP**：`dio`，通过拦截器统一注入 `Authorization: Bearer <token>` 并全局捕获 `401` 退回登录；支持附件二进制流上传与产出文件流式下载。
- **SSE**：基于 `dart:io` `HttpClient` 自封装轻量 `SseClient`，支持自定义请求头、UTF-8 分片边界、心跳注释、`Last-Event-ID` 与指数退避重连，供单会话流与后台聚合事件流复用。
- **路由**：`go_router` + `refreshListenable: authState` 登录态守卫，声明 `/login`、`/chat/:threadId`、`/image-preview`、`/settings`，支持通知 Deep Link 与 Share Intent 直达目标线程。
- **数据模型**：手写不可变 Dart 类 + `fromJson` / `toJson`，不引入 `build_runner` 代码生成。
- **渲染与存储**：纯 Flutter 原生组件渲染流式 Markdown 与 LaTeX 公式；Android Keystore 加密存储设备令牌；本地 SQLite 仅做只读快照缓存与草稿保留，不做离线待发队列。

### 分模块推进清单
1. [01-scaffold-auth-and-devices.md](issues/01-scaffold-auth-and-devices.md)：工程骨架、认证登录与设备管理。
2. [02-chat-streaming-and-cache.md](issues/02-chat-streaming-and-cache.md)：完整聊天核心、流式公式渲染与本地只读缓存。
3. [03-attachments-outputs-and-share.md](issues/03-attachments-outputs-and-share.md)：附件收发、产出文件打开与系统 Share Intent。
4. [04-no-gms-push-alarms-and-hyperos.md](issues/04-no-gms-push-alarms-and-hyperos.md)：无 GMS 主动推送双保险、免打扰与小米 HyperOS 适配。

## Out of Scope

- 目标、长期记忆、定时任务的完整管理页面与桌面小组件（Glance）留待下一迭代。
- iOS 与 Mac 客户端、全双工实时语音（阶段 4）。
- Web 端已登录设备管理页面。

## References

- [ADR 0036](../../docs/adr/0036-flutter-android-client-in-monorepo.md)
- [ADR 0037](../../docs/adr/0037-device-token-client-auth.md)
- [ADR 0038](../../docs/adr/0038-android-no-gms-proactive-push.md)
- [阶段 3A Spec](../client-api-foundation/spec.md)
