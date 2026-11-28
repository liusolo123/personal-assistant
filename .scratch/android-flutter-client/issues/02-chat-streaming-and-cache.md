# 02 完整聊天核心、流式公式渲染与本地只读缓存

Status: done
Blocked by: 01

## Scope

实现手机端高频文字对话全流程、侧滑会话管理、纯 Flutter 原生流式 Markdown/LaTeX 渲染与本地只读 SQLite 快照缓存。

## Deliverables

- 自封装 `SseClient`（基于 `dart:io` `HttpClient`，支持 `Authorization`、`Last-Event-ID`、心跳与指数退避重连）及单元测试。
- `CacheDb`（SQLite 只读快照缓存会话列表、已加载消息与输入框未发草稿；不做离线待发队列）。
- `DirectoryState` 与 `ChatState`：消费单会话快照/分页加载、单会话 SSE 流式增量与目录状态更新。
- 侧滑会话抽屉（`ThreadDrawer`）：主会话 + 旁聊按活跃排序、未读红点、并发「回复中」标记、新建/改名/归档/恢复旁聊。
- 聊天交互：
  - 纯 Flutter 原生 `MarkdownMathView`（流式 Markdown、`$...$`/`$$...$$` 公式渲染、冷门语法降级、代码块一键复制）及组件测试；
  - 助理主动消息来源标签渲染、回复底部模型名与净耗时元信息、复制按钮；
  - 回复中「停止」、默认排队并在排队卡片一键「转为插入当前回复」、失败/中断消息手动「重新发送」；
  - 底部输入栏线程级模型与思考强度切换（含非视觉模型提示）。

## Acceptance Criteria

1. 单元测试（`SseClient`、`MarkdownMathView`）与 `flutter analyze` 通过，产出可覆盖安装的签名 Release APK。
2. 小米 13 上可流畅收发主会话与旁聊消息、上翻分页加载、切换模型与思考强度。
3. 流式输出中 Markdown、代码块复制与 LaTeX 公式渲染正常，软键盘弹起与自动滚底无错位。
4. 断网或冷启动可立即展示缓存历史；回复中「停止」「排队转插入」与失败「重新发送」均正常。
