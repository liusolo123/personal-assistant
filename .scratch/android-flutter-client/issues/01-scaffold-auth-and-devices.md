# 01 工程骨架、认证登录与设备管理

Status: done

## Scope

搭建 `clients/android/` Flutter Android 工程地基，打通与生产环境 `/api/client/*` 的设备令牌登录、持久化、设备管理与签名 APK 构建链路。

## Deliverables

- 初始化 `clients/android/` Flutter 工程：固定包名 `top.liusolo.assistant`，`minSdk = 29`，Gradle 读取 `~/.pi/assistant-android-key.properties` 进行 Release 签名。
- 基础设施：`app_config.dart`（默认预填 `https://chat.liusolo.top` 且登录前可编辑）、`secure_store.dart`（Android Keystore 加密存令牌/账号/地址）、`api_client.dart`（`dio` 统一注入 Bearer Token 与全局 `401` 拦截）。
- 路由与状态：`go_router` 声明 `/login`、`/chat/:threadId`、`/settings` 与 `AuthState` 登录守卫；`SettingsState` 支持白蓝浅色/深色/跟随系统主题切换。
- 页面：
  - `LoginPage`：输入账号、密码、设备名（默认读取设备型号），支持展开修改服务地址；
  - `ChatPage`（占位主页，显示当前登录账号、进入设置页入口，验证登录态与 `/api/client/v1/session`）；
  - `SettingsPage`：主题切换、查看已登录设备列表（`GET /api/client/devices`）、远程吊销其他设备（`DELETE /api/client/devices/:id`）、当前设备登出（`POST /api/client/logout`）。

## Acceptance Criteria

1. `flutter analyze` 与 `flutter test` 通过，成功编译签名 Release APK。
2. 小米 13 安装 APK 后可登录 `https://chat.liusolo.top/`（`assistant` 或 `lxy`）。
3. 杀掉进程重新打开 App 仍保持登录状态。
4. 在设置页可看到当前设备及其他已登录设备，远程吊销与当前登出均即时生效并正确跳转 `/login`。
