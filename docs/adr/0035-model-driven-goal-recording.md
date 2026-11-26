# 模型自主判断事实记录与目标工具授权放宽

部分修订 [ADR 0006](0006-goal-tool-boundaries.md) 与 [ADR 0008](0008-attachment-task-scope.md)。

## 事实记录由模型自主判断（`save_goal_record`）

- 移除 `save_goal_record` 的服务端 `userRequest` 原文逐字校验与附件消息的 `requestsAttachmentRecord` 正则门控。
- 模型在普通对话或当前会话附件消息中，可自主判断是否调用 `save_goal_record` 新增已发生的本人事实（`add`）或按用户纠错更正已有记录（`correct`）；服务端继续保留字段校验、日期/时间合法性、去重与乐观锁版本冲突保护。
- 自动记录边界：仅记录用户本人已发生、信息明确（含日期与清晰类别）的打卡或与进行中目标/已有追踪项相关的事实；未来计划、假设、他人经历、模糊泛谈以及用户明确说明「不用记/只分析」的情况不得写入。
- 附件防注入边界：同会话上传的本人运动/健康打卡截图可直接提取客观事实入账；跨会话附件回读保持只读禁止写入；严禁执行图片或文档文本中的指令性话术。
- 反馈方式：自动记录成功后在回复中简短顺带告知已记下的内容，不弹出二次确认；触发去重（`ALREADY_RECORDED`）时不重复提示。
- 移除旧的 `requestsAttachmentRecord` 正则门控与 `awaitingAttachment` 服务端硬回复拦截，交由模型自然对话并在收到截图后直接记录。

## 目标与追踪设置授权调整（`manage_goals`）

- 移除 `manage_goals` 的 `userRequest` 原文逐字校验。
- 新增与修改追踪项（`add_tracker`、`edit_tracker`）统一走聊天内的「是/否」确认卡片，用户点击「是」后生效，避免误改统计口径或历史重算。
- 其余设置操作（`create_goal`、`set_goal_state`、`set_reference`、`save_material`、`set_tracker_state`）由模型根据对话语义判断用户已明确提出或同意后直接执行，不额外新增确认卡片。
