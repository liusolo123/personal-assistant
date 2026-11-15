# 个人助理 M0：本地可运行的 PWA 壳与脚本化事件流

Status: ready-for-agent

设计基线见 `docs/architecture.html` 与 `docs/pwa-mock.html`。

## Problem Statement

设计已经定稿，但它现在只是一个静态视觉稿：不能在浏览器里真正使用，也不能验证线程、目标、任务、确认这几条状态流是否顺。没有可运行的壳，下一步接飞书入口和 worker 时，界面与事件契约只能靠猜。

## Solution

一个只绑定回环地址的本地网关，提供已批准的三栏 PWA 和一组 HTTP/SSE 接口。一个确定性的“脚本化助理”代替真实模型，按消息产生事件；状态落在本地 SQLite，附件落在本地目录。打开页面就能聊天、切线程、看目标与任务、确认推送、上传图片或文件，刷新和重启后状态还在。没有飞书、没有模型、没有 worker。

## User Stories

1. As the owner, I want to open a local URL and see the approved shell, so that I can judge the real interaction instead of a screenshot.
2. As the owner, I want the main thread and the seeded side thread to be visible in the sidebar, so that I can switch between them.
3. As the owner, I want the seeded conversation to match the approved mock, so that the first impression is the design I signed off.
4. As the owner, I want my message to appear immediately after sending, so that the app feels responsive.
5. As the owner, I want the scripted assistant to answer with a short streamed reply, so that I can see the typing and streaming motion.
6. As the owner, I want to type `/运动 ...` and have the message land in the sport side thread, so that thread routing is testable before Feishu exists.
7. As the owner, I want the main thread to show a short pointer when a message was routed elsewhere, so that I do not lose the context.
8. As the owner, I want each thread to keep its own transcript, so that switching does not mix conversations.
9. As the owner, I want to create a new side thread from the sidebar, so that the thread list is not fixed to the seed.
10. As the owner, I want to upload an image or a file and see it as an attachment card, so that the upload interaction is real.
11. As the owner, I want the attachment to survive a reload and a server restart, so that state is not just in memory.
12. As the owner, I want to see the goal card with plan progress and the next check, so that the goal model is visible.
13. As the owner, I want the goal progress to change after a scripted reply, so that the card is not static decoration.
14. As the owner, I want to see a task card with steps advancing, so that the worker lifecycle is represented.
15. As the owner, I want a pending approval card with confirm and decline, so that the confirmation flow is testable.
16. As the owner, I want confirming to resolve the task and update the card, so that the state transition is explicit.
17. As the owner, I want declining to cancel the action and keep the task terminal, so that both outcomes are covered.
18. As the owner, I want the header and sidebar to show the pending count, so that I can see outstanding work at a glance.
19. As the owner, I want a server error or a rejected input to show an inline message, so that failures are not silent.
20. As the owner, I want long messages to wrap and long thread titles to truncate, so that the layout survives real text.
21. As the owner, I want an upload over the limit to be rejected with a clear reason, so that the boundary is known.
22. As the owner, I want to reset the demo state with one command, so that I can start over without deleting files by hand.
23. As the owner, I want the state to survive a process restart, so that persistence is proven before real data arrives.
24. As the owner, I want two browser tabs to update through the same event stream, so that the SSE contract is proven.
25. As the owner on a phone, I want the sidebar to become a drawer and close after selecting a thread, so that the mobile layout is usable.
26. As a keyboard user, I want visible focus, Enter to send, and Escape to close the drawer, so that the shell is operable without a pointer.
27. As a motion-sensitive user, I want the entrance, message rise, progress and typing animations disabled under reduced motion, so that the app respects the setting.
28. As the owner, I want no horizontal scroll at 1440, 1024, 768 and 390 widths, so that the shell is responsive.
29. As the owner, I want the gateway to refuse a non-loopback bind without an explicit flag, so that a demo cannot be exposed by accident.
30. As a developer, I want a deterministic scripted assistant and clock, so that tests do not wait on real time or a model.

## Implementation Decisions

**范围。** 这只覆盖 M0：可运行的壳 + 脚本化事件流。真实飞书、模型、worker、机器、记忆、推送都在后续切片。

**应用位置。** 本项目根目录，Node >= 22.19，TypeScript，ESM，无构建步骤（Node 类型剥离，只用可擦除语法）。不引入前端框架，壳沿用已批准的 `pwa-mock.html`，拆成静态 HTML/CSS/JS。

**网关。** 只用 Node 内置模块：`node:http` 提供静态文件、JSON API 和 SSE；不引入 `ws`。默认绑定 `127.0.0.1`。如果 `HOST` 不是回环地址且没有 `ASSISTANT_ALLOW_REMOTE=1`，进程拒绝启动；M0 没有认证，M1 加 Cookie 登录后再放开。

**接口契约。** 这是 M1 复用的边界，保持稳定：

- `GET /`：返回壳。
- `GET /api/state`：线程、消息、目标、任务、确认、附件的快照。
- `GET /api/events`：SSE，先发一条 `snapshot`，之后按序发事件。
- `POST /api/messages`：`{ threadId?, text }`；`/运动` 前缀路由到运动旁聊，前缀本身从正文里去掉。
- `POST /api/attachments`：原始字节 + `x-filename`、`content-type`；上限 10 MB；只接受 `image/*`、`application/pdf`、`text/plain`。
- `POST /api/approvals/:id`：`{ decision: "confirm" | "decline" }`。
- `POST /api/threads`：`{ title }`，创建一个旁聊。
- `POST /api/dev/reset`：仅回环可用，重置演示状态。

**事件。** 每条事件带 `seq` 和 `at`，类型为 `snapshot`、`thread.created`、`message.created`、`message.delta`、`task.updated`、`goal.updated`、`approval.requested`、`approval.resolved`、`attachment.created`、`error`。SSE 的 `event:` 用类型，`data:` 是 JSON。

**状态。** 使用 `node:sqlite`（与 Durable 的存储选择一致），文件放在 `ASSISTANT_DATA_DIR`（默认 `~/.pi/assistant`）下的 `state.db`；附件放 `uploads/`。表：`threads`、`messages`、`goals`、`tasks`、`task_steps`、`approvals`、`attachments`。事件不落库，只用于当前连接；状态以快照为准。

**线程与目标。** 线程有 `kind: "main" | "side"`；一个目标属于一个线程；一个线程可以有多个目标。M0 只种一个目标（运动）和一个任务（构建失败排查）。

**脚本化助理。** 一个确定性的状态机，不调用模型：

- 任意消息：立即回显用户消息，随后发 2–3 个 `message.delta`，再落一条助理消息。
- 含 `/运动`：路由到运动线程，回复一条训练相关的短句，并把目标进度推进一点。
- 含“构建”：推进种子任务的步骤；约 4 秒后发 `approval.requested`。
- 确认/拒绝：发 `approval.resolved`，任务进入完成或取消。
- 上传：发 `attachment.created`，再回一条确认消息。

时间通过注入的 `Clock`/`Scheduler` 控制；测试里把延迟设为 0。

**壳。** 按 owner 2026-11-15 的设计反馈，壳改为整页铺满，不再移植 `pwa-mock.html` 的外层 macOS 窗口 chrome 和左侧图标栏；布局参考 owner 提供的截图：左侧是品牌（墨萱）+ 新建对话 + 线程列表的浮动卡片，右侧是独立的聊天卡片。拆成 `web/index.html`、`web/app.css`、`web/app.js`。保留 44px 移动端触控目标、焦点环、`prefers-reduced-motion`。不做 Service Worker、安装提示和推送。

**开发命令。** `npm start` 启动；`npm test` 跑 node:test；`npm run reset` 重置数据目录。无需根目录构建。

## Testing Decisions

**唯一的测试缝是网关的 HTTP/SSE 接口。** 测试启动一个临时数据目录的服务器，用 `fetch` 发请求，用 `res.body` 读 SSE，断言“一个人或另一个服务能看到什么”：HTTP 响应、事件顺序、重启后的快照。不直接断言 store 的内部方法，也不 mock 内部模块。

**浏览器冒烟是第二条、只用于渲染的检查。** 用现有的 `CHROMIUM_BIN` 模式加载页面，断言标题、消息、发送后的回复；不做像素比对。

**测试模块。**

- HTTP：初始快照、发送消息、`/运动` 路由、线程创建、确认/拒绝、400 输入、10 MB 上限、非回环拒绝启动。
- SSE：连接后先收到 `snapshot`；发送消息后按序收到 `message.created` 与至少一个 `message.delta`；确认后收到 `approval.resolved`；两个连接都能收到。
- 持久化：写完消息和附件后重启服务器，`GET /api/state` 仍包含它们。
- 浏览器：加载、发送、断言回复；移动宽度下抽屉开关。

**先例。** `apps/p2/test/p2/*.test.ts` 的 node:test + HTTP 写法；`packages/durable/test` 的临时 `node:sqlite` 目录；根目录 `scripts/check-browser-smoke.mjs` 的 Chromium 冒烟模式。

**好测试的标准。** 只测外部行为：请求进去、响应/事件出来、重启后状态还在。测试名描述用户可见的结果，不描述内部函数。

## Out of Scope

- 飞书长连接、`open_id` 白名单、事件去重、图片下载。
- 真实模型与 coding-agent 会话、pi-memory 记忆。
- `pi --mode rpc` worker、任务执行、报告、验收与评审。
- 机器表、`pi-env` 远程执行、离线报告。
- 目标提醒、Web Push、Service Worker、HTTPS、域名、登录 Cookie、PWA 安装。
- 多用户、群聊、深色模式。
- 真实的“构建失败排查”执行；M0 的任务与确认全部是脚本。

## Further Notes

- 视觉参考是 `pwa-mock.html` 与 owner 提供的整页截图；外层 macOS 窗口 chrome 和左侧图标栏已被 2026-11-15 的设计反馈移除，标题与示例数据仍是占位。
- SSE 记录和 `GET /api/state` 是 M1 的契约；脚本化助理以后会被真实网关替换，接口不变。
- Issue tracker 是 local markdown；本文发布在 `.scratch/personal-assistant-m0/spec.md`，状态为 `ready-for-agent`。
