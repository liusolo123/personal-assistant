# 个人助理 M1：飞书入口与真实助理

Status: ready-for-agent

M0 已交付本地壳与脚本化事件流；M1 把入口和对话换成真的。设计基线见 `docs/architecture.html`。

## Problem Statement

M0 只能在浏览器里演示：消息由脚本生成，助理不会思考，也没有真实入口。它证明不了飞书长连接能不能收到我的消息、图片能不能落下来、真实模型能不能在已有线程里回答，以及助理能不能自己更新目标、创建任务。没有这两条真实链路，后面的 worker 和部署都没有可靠的起点。

## Solution

网关增加飞书长连接入口：只接受我的私聊消息，文本、图片和文件进入对应的线程；飞书侧不发任何回复。同一批线程改由真实助理会话回答，回复经原有 SSE 流式显示在 PWA。助理可以只读数据目录、创建旁聊、更新目标、创建任务；任务由 M0 的 stand-in worker 推进并请求确认，真实 worker 留到 M2。飞书或模型没配置时，应用退回 M0 的脚本化模式并在界面上标明。

## User Stories

1. As the owner, I want to send a Feishu DM to the bot and see it appear in the main thread of the PWA, so that the real ingress is proven end to end.
2. As the owner, I want messages from anyone other than my `open_id` to be ignored and logged, so that the bot cannot be driven by someone else.
3. As the owner, I want a duplicated Feishu event to be ignored, so that network retries never create duplicate messages.
4. As the owner, I want `/运动 ...` from Feishu to land in the sport side thread, so that thread routing works from the real entry.
5. As the owner, I want a photo sent in Feishu to appear as an attachment in the thread, so that I can show the assistant what I mean.
6. As the owner, I want a file sent in Feishu to appear as a downloadable attachment, so that documents work too.
7. As the owner, I want unsupported Feishu message types to be ignored with a readable log, so that stickers or voice notes do not break the thread.
8. As the owner, I want the PWA to show whether Feishu is disabled, connecting, connected or disconnected, so that I know if a silent bot is a network problem.
9. As the owner, I want a Feishu message that arrived while the gateway was down to be absent rather than duplicated on reconnect, so that the display stays honest.
10. As the owner, I want Feishu to never receive a reply, card or notification, so that the PWA remains the only conversation surface.
11. As the owner, I want the real assistant to answer my message with streamed text in the PWA, so that the conversation is no longer scripted.
12. As the owner, I want the assistant's reply to stay in the thread that received the message, so that side threads do not leak into the main thread.
13. As the owner, I want the assistant to read files inside the assistant data directory but not write, execute or reach the host, so that read-only tools are provably the only capability.
14. As the owner, I want the assistant to create a side thread when a topic deserves one, so that a conversation can split without me using a prefix.
15. As the owner, I want the assistant to update the sport goal's progress and next check, so that the goal card reflects what I reported.
16. As the owner, I want the assistant to create a task with steps, so that “help me fix the build” becomes a visible task card instead of prose.
17. As the owner, I want the task to be advanced by the existing stand-in worker, so that the approval flow stays usable until real workers arrive.
18. As the owner, I want the task card to say that its worker is a stand-in, so that I never mistake a demo for real execution.
19. As the owner, I want to confirm or decline the stand-in task's action, so that the M0 approval contract still holds.
20. As the owner, I want a message sent while the assistant is answering to queue as a follow-up, so that I do not lose it.
21. As the owner, I want an explicit “停” or the stop button to abort the current answer, so that I can interrupt a wrong direction.
22. As the owner, I want each thread's assistant session to resume after a gateway restart, so that continuity does not depend on the process staying up.
23. As the owner, I want the PWA and the assistant to agree on the thread transcript after a restart, so that no half-written reply survives as a real message.
24. As the owner, I want a missing model or auth to put the app in scripted mode with a visible banner, so that local development never silently answers with a model I did not configure.
25. As the owner, I want missing Feishu credentials to leave the PWA fully usable and show Feishu as disabled, so that I can develop without the bot.
26. As the owner, I want messages that came from Feishu to carry a small source chip, so that I can tell them apart from PWA input.
27. As the owner, I want two browser tabs to receive the same Feishu message, assistant reply and task update, so that the SSE contract survives the new sources.
28. As the owner, I want a failed resource download to leave a readable error in the log and no broken attachment, so that one bad file does not poison the thread.
29. As the owner, I want the Feishu connection to reconnect by itself and reflect the state, so that a laptop sleep is not fatal.
30. As the owner, I want the gateway to stay loopback-only in M1, so that a real ingress does not expose an unauthenticated UI.
31. As the owner, I want an over-limit or unsupported Feishu attachment rejected with a reason, so that the same limits as PWA upload apply.
32. As a developer, I want Feishu events and model responses to be injectable fakes, so that tests never need the network or a paid model.

## Implementation Decisions

**范围。** M1 只做真实入口与真实对话。worker 仍是 stand-in；记忆、提醒、推送、部署与认证留到后续切片。

**飞书接入。** 使用飞书官方 Node SDK 的长连接客户端（`WSClient` + `EventDispatcher`），不配置公网回调。应用只订阅 `im.message.receive_v1`，不调用任何发送、回复或卡片接口；飞书零出站。M1 只处理单聊；群聊、语音、视频、富文本、表情包、合并转发都记录为不支持并忽略。飞书控制台的“事件订阅方式 = 长连接”、机器人能力、`im:message` 与 `im:resource` 权限、把机器人加进单聊，是部署前置条件。

**身份与去重。** `FEISHU_OWNER_OPEN_ID` 是唯一允许的发送者。其他发送者只记录一次 `open_id` 便于配置，不落消息。每个事件的 `event_id` 写入一张去重表，重复事件直接忽略；`message_id` 也作为第二重幂等键。事件先落库再去重判断，确保网络重试不会产生两条消息。

**消息与附件。** 飞书文本解析成消息正文；图片和文件通过 `im:resource` 下载，沿用 10 MB 和类型限制，落进现有附件目录。消息增加来源字段（`local` / `feishu`）和外部消息 ID；附件沿用现有模型。下载失败只记日志，不产生半条附件消息。飞书消息先写入线程，再交给助理；线程路由沿用 `/运动` 前缀，前缀从正文中去掉并留下指针。

**入口状态。** `GET /api/state` 增加入口状态：`disabled | connecting | connected | disconnected`，带最后事件时间和最后错误。PWA 的状态胶囊显示飞书与助理模式。断开时消息仍可本地输入，重连不补发停机期间的事件。

**真实助理。** 每个线程一个 `AgentSession`（coding-agent SDK），主线程启动时创建，旁聊按需创建。会话文件放在助理数据目录下，线程记录保存会话路径；重启时恢复同一会话；缺失时新建并在日志中说明。助理的 `cwd` 限定在助理数据目录，工具面只开只读工具（`read`、`grep`、`find`、`ls`），不开 `bash`、`write`、`edit`；项目扩展与 MCP 不加载。

**助理工具。** 除只读工具外，只注册三个控制工具：

- `thread.create({ title })`：创建一个旁聊并发出 `thread.created`。
- `goal.update({ progress?, nextCheck?, plan? })`：更新当前线程的目标，发出 `goal.updated`。
- `task.create({ title, steps })`：创建一个任务，交给 stand-in worker 推进，发出 `task.updated`。

工具通过 `customTools` 注册，schema 关闭；不提供通用的“任意写入”工具。工具失败返回可读错误，不让模型猜。

**系统提示。** 一个小的扩展钩子在每次运行前注入：助理身份、当前线程标题、该线程的目标摘要、任务摘要、飞书零出站规则、只读边界、stand-in worker 的说明。跨线程只提供标题和一行摘要，不注入其他线程的完整记录。

**流式回复。** 订阅会话的文本增量，映射到现有 `message.delta`；完成时落一条 `message.created`。工具调用产生的状态更新在运行中立即发出。进程在流式过程中退出时，半条回复不落库，重启后线程显示最后一条完整消息；会话按最后完成的轮次恢复。

**忙碌与中断。** 会话在流式时收到新消息默认排队为 follow-up；`停`、`取消` 或 PWA 的停止按钮调用 `abort`。中止后不落半条回复，PWA 显示“已停止”。Feishu 消息也走同一条路径。

**模式回退。** `ASSISTANT_MODE=auto | real | scripted`，默认 `auto`：有模型与 auth 时用真实助理，否则用 M0 的脚本化助理并在 PWA 标记“脚本化”。`ASSISTANT_MODEL` 指定 `provider/model`。真实助理复用助理 agent 目录的认证；没有独立目录时使用现有 `~/.pi/agent` 的 auth，但工具白名单和资源加载被收紧。测试通过注入的 faux provider 运行，不产生真实请求。

**Stand-in worker。** M0 的任务与确认状态机保留；`task.create` 创建任务后，由确定性的 stand-in 推进步骤并请求确认。任务卡的 worker 标签写“stand-in · M1 演示”。确认/拒绝的行为不变。M2 用真实 `pi --mode rpc` worker 替换它。

**配置。** 新增 `FEISHU_APP_ID`、`FEISHU_APP_SECRET`、`FEISHU_OWNER_OPEN_ID`；任一缺失则入口 `disabled`，应用照常启动。新增 `ASSISTANT_MODEL`、`ASSISTANT_MODE`。`HOST` 仍默认回环；M1 不引入认证，也不允许非回环暴露。

**依赖。** 增加 `@earendil-works/pi-coding-agent`（精确版本，与本地 pi 1.5.2 一致）和飞书官方 SDK（精确版本，锁文件一并审查）。飞书 SDK 的传递依赖进入锁文件；不引入生命周期脚本。M0 的零依赖前端保持不变。

**数据。** 线程表增加会话路径；消息表增加来源与外部 ID；新增飞书事件去重表。其余表沿用 M0。状态快照与 SSE 继续是 PWA 的唯一数据源。

## Testing Decisions

**主测试缝仍是网关的 HTTP/SSE 接口。** 所有端到端断言只看用户可见的结果：状态快照、事件顺序、重启后的消息、线程隔离、模式与入口状态。测试不读内部表，也不断言 SDK 调用次数。

**唯一新增的外部缝是飞书传输。** 定义一个 `FeishuTransport` 端口：启动/关闭、事件回调、资源下载、连接状态。真实实现用官方 SDK；测试注入 fake，喂入录制的 `im.message.receive_v1` 载荷和字节。这样可以覆盖身份、去重、文本/图片/文件、下载失败、不支持类型和重连状态，而不碰网络。

**模型用 faux provider。** 复用 coding-agent 测试套件的 faux provider 模式，脚本化文本与工具调用；断言 PWA 收到流式回复，`thread.created`、`goal.updated`、`task.updated` 与确认卡按顺序出现。测试里不出现真实模型、密钥或付费 token。

**测试模块。**

- 入口：owner 通过、陌生发送者忽略、重复事件只落一条、文本/图片/文件、下载失败、不支持类型、状态变化、零出站。
- 助理：流式文本、线程隔离、只读工具边界、`thread.create`、`goal.update`、`task.create`、忙碌排队、`停` 中止、重启恢复、模式回退。
- 既有 M0 契约：SSE 快照、线程、目标、任务、确认、附件、浏览器冒烟全部保持通过。
- 浏览器：Feishu 来源标记、入口状态胶囊、脚本化横幅；不发真实请求。

**先例。** `test` 的 HTTP/SSE 测试；pi 源码中 `packages/coding-agent/test/suite/harness.ts` 的 faux provider（未随 npm 包导出）；M0 的浏览器测试与临时数据目录模式。

**好测试的标准。** 只测外部行为：一条飞书事件进去，线程、事件和界面出来；一条模型回复进去，PWA 看到流式文本和工具效果；重启后状态仍在。不断言内部函数、SDK 调用或表结构。

## Out of Scope

- 记忆（pi-memory）与跨线程长期记忆。
- 真实 worker（`pi --mode rpc`）、任务执行、验收与评审。
- 机器表、`pi-env` 远程执行、离线报告。
- 提醒、Web Push、Service Worker、HTTPS、域名、登录 Cookie、服务器部署。
- 飞书群聊、多人、语音/视频、富文本、表情包、合并转发、引用原文。
- 飞书任何出站（回复、卡片、通知）。
- 深色模式。
- 真实任务的执行结果；M1 的任务是 stand-in 演示。

## Further Notes

- 飞书控制台的前置配置写在应用 README：创建自建应用、开机器人、事件订阅选长连接、订阅 `im.message.receive_v1`、申请 `im:message` 与 `im:resource`、把自己加进单聊、把 `open_id` 填进环境变量。
- 助理回复只出现在 PWA；飞书里看不到“已收到”。这是刻意的，M1 不改。
- 如果真实模型未配置，应用仍可完整演示 M0 的脚本化流程；PWA 必须明确显示“脚本化”，不能让人误以为是模型。
- stand-in worker 是 M1 的桥；M2 用真实 worker 替换时，任务卡、确认卡与 SSE 契约不变。
- 飞书 SDK 的版本、锁文件变化和传递依赖需要在同一个变更里审查；不接受生命周期脚本。
- 本轮仍只绑回环。真实入口不等于真实部署；部署、认证和推送是后续切片。
- 本项目独立于 pi checkout；M1 通过 npm 发布的 pi 包使用 `AgentSession`。pi 的 faux provider harness 不在 npm 包的导出里，M1 实现时把需要的部分 vendored 到 `test/`，或另定 fake 方案。
