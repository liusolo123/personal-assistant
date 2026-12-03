# 02: 对话内仓库浏览与文件只读工具（含零噪声、热生效与单轮版本锁定）

**What to build:** 让已配置 GitHub PAT 的用户在**主会话（Main Thread）**及所有未归档**旁聊（Side Thread）**（含其中的**语音通话（Voice Call）**）中按需列举仓库、查看分支状态、浏览目录与按行读取文件内容，同时建立按需**单轮版本锁定（Per-Turn Commit Pinning）**、单轮硬预算与安全隔离护栏。

**Blocked by:** 01: 账号级 GitHub PAT 凭据存储、连通校验与客户端管理 API

**Status:** done

- [x] 未配置 PAT 的账号在发起对话时，服务端完全不注册任何 `github_*` 工具，也不注入 GitHub 提示词段落（零额外开销与缓存扰动）。
- [x] 账号保存、更换或清除 PAT 后，所有活跃会话无需重启服务，在下一轮提问时立即生效（动态挂载或移除工具与提示词段落）。
- [x] 已配置 PAT 时，向主会话与未归档旁聊（含实时语音通话）挂载 4 个只读工具：`github_list_repos`、`github_get_repo_status`、`github_list_files`、`github_read_file`，支持读取 PAT 授权私有仓库以及任意 GitHub 公开仓库。
- [x] 实现按需**单轮版本锁定**：不调用 GitHub 工具的普通对话轮次零上游 API 请求；同一轮内首次访问某仓库分支时解析并锁定当前 `HEAD` commit SHA，本轮后续对该仓库同一分支的目录列举与文件读取默认钉死在该 SHA，下一轮再重新解析最新 HEAD；显式传入历史 commit SHA 时按该历史 SHA 读取。
- [x] `github_read_file` 支持按行范围读取文本文件，拒绝非法路径（如路径穿越）与二进制文件，单次返回受 32 KB 字节上限截断并附带截断说明及实际读取的短 commit SHA，引导模型在回复中标注路径、行号与短 SHA。
- [x] 建立单轮最多 12 次 GitHub 工具调用的硬预算（不含首次自动锁定分支 HEAD 的内部解析），超限时返回预算耗尽回执；遇到 `401`/`403`/`429` 或 15 秒超时时直接向模型返回清晰脱敏错误并提示用户到 Android 设置页检查或更新 PAT。
- [x] 与单条消息的网页禁网搜索标志解耦：关闭网页搜索时仍可正常使用已配置的 GitHub 只读工具；实时语音通话复用既有慢工具过渡播报与**语音播报清洗（Speech Sanitization）**。
- [x] 严格执行隔离边界：不向后台**定时任务（Scheduled Job）**的**助理执行（Agent Run）**挂载 GitHub 工具；不将仓库挂载或写入 `/workspace` 沙箱；系统提示词明确仓库内容为不可信外部资料（防提示词注入）且不将代码细节写入**长期记忆（Long-Term Memory）**。
- [x] 服务端端到端测试（假模型 + 本地假 GitHub REST 服务）完整覆盖未配置零噪声、热生效、4 个工具行为、公开仓库读取、单轮版本锁定（含中途推进远程 HEAD 与显式历史 SHA）、12 次预算拦截、32 KB 截断与二进制拒绝、异常降级、禁网解耦及后台任务隔离。

## Comments

- 实现于 [github-tool.ts](../../../src/main-thread/github-tool.ts)（4 个工具、单轮锁定表、12 次预算、32 KB 截断与提示词扩展）、[github-client.ts](../../../src/main-thread/github-client.ts)（仓库元数据、commit 解析、目录与文件内容读取）、[main-thread.ts](../../../src/main-thread/main-thread.ts)（每轮创建 `GitHubTurnAccess` 并切换工具挂载）、[thread-directory.ts](../../../src/main-thread/thread-directory.ts)（主会话与旁聊注册工具与扩展）；端到端测试见 [github-tools.test.ts](../../../test/github-tools.test.ts)。
- **零噪声与热生效**：工具始终注册但每轮开始时根据当前 PAT 调用 `setActiveToolsByName`，未配置时不会出现在送往模型的工具列表，也没有 `personal_assistant_github` 提示词段落；保存或清除 PAT 后下一轮立即切换，无需重启或重建会话。
- **单轮版本锁定**：`GitHubTurnAccess.pins` 仅存在于当前用户轮次，键为 `owner/repo#branch`；首次访问解析 `HEAD` 并写入，本轮后续目录/文件读取复用该 SHA。`ref` 为 40 位 SHA 时直接使用且不写入分支锁定；新用户消息（含旁聊插入）会重置锁定表与预算。
- **只读工具**：`github_list_repos`（关键字过滤与条数上限）、`github_get_repo_status`、`github_list_files`、`github_read_file`；均支持 PAT 授权私有仓库和任意公开仓库。`github_read_file` 按行返回带行号内容，拒绝 `..`/反斜杠/控制字符与二进制，单次总返回严格不超过 32 KB，并附带 `path:start-end` 与短 SHA 提示。
- **预算与异常**：每次工具调用先同步扣减 12 次预算（内部 HEAD/仓库元数据解析不计），超限直接回执；`401`/`403` 提示到 Android 设置页检查或更新 PAT，`429`/`5xx` 返回脱敏原因，绝不回显 Token。
- **隔离与语音**：未将仓库挂载进 `/workspace`，工具无写入副作用，提示词明确不写长期记忆；后台 `ProactiveRunner` 独立构建 `customTools`，不含 GitHub 工具（新增测试用真实后台执行路径验证）；语音轮次复用主会话同一工具集与既有慢工具过渡播报（`toolActivityLabel` 已补充 GitHub 标签）及语音清洗。
- 测试覆盖：未配置零噪声、保存/清除热生效、禁网消息仍可用、4 个工具行为、公开仓库、单轮锁定（中途推进 HEAD 后本轮仍读旧 SHA、下一轮切新 SHA）、显式历史 SHA、旁聊挂载、双账号隔离、路径/二进制/32 KB 边界、12 次预算、401/403/429/5xx 降级及后台任务不挂载。15 秒硬超时未在端到端测试中真实等待，其映射路径与其余上游错误共用同一客户端封装。
