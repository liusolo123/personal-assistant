# Android 客户端采用 Flutter 并置于 Monorepo

阶段 3 移动端首版面向 Android（最低 API 29，当前主力验证机为小米 13），决定采用 **Flutter** 开发并放在当前仓库的 `clients/android/` 子目录下，与服务端 `/api/client/v1/*` 契约和 ADR 同仓演进。

首版功能边界收敛为「设备登录/登出（支持 `assistant`/`lxy`，不含管理后台）+ 完整聊天（主会话与旁聊、流式 Markdown 与公式、附件与产出文件、停止/排队/插入、线程级模型与思考强度）+ 主动推送与通知直达 + 系统 Share Intent 分享接入」；目标、长期记忆、定时任务的完整管理页及桌面小组件留到下一迭代。移动端本地数据库仅做只读快照缓存（冷启动秒开、断网可翻看历史）并保留输入框草稿，不做离线待发队列，延续 [ADR 0022](0022-failure-diagnostics-and-manual-resend.md) 的手动重发语义。

## Considered Options

- **Tauri v2**：可直接复用 `web/app/`，但 Android 端需额外维护 Rust/NDK/JNI 与 Kotlin 三层桥接，后台保活、闹钟、分享与后续硬件 AEC 语音调试成本高，且受国产 ROM WebView 碎片化与软键盘视口问题影响。
- **纯原生 Kotlin + Jetpack Compose**：Android 单平台 API 最直接，但若后续扩展 iOS 会导致双端完全重写。选择 Flutter 在保留较短的 Dart <-> Kotlin 桥接路径的同时，为后续跨端留出空间。
- **独立仓库**：虽然可隔离构建依赖，但会割裂服务端 `/api/client/v1/*` 契约与移动端联调演进，不利于单人快速迭代。

## Consequences

- `clients/android/` 内的构建产物与本地签名密钥须加入 `.gitignore`，不得提交入库。
- Android 系统级能力（无 GMS 前台保活、精准闹钟、Share Intent、后续阶段 4 的硬件 AEC 实时语音）通过 Flutter 插件或少量 Kotlin `MethodChannel`/`EventChannel` 原生代码接入。
