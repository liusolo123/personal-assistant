# 工具权限放宽：搜索覆盖附件回读与跨会话查阅、公开文件下载、沙箱资源上限

Status: ready-for-agent

## Problem Statement

用户在使用助理时，多处权限过窄导致模型能力无法充分发挥：

- 用户发送截图或文档并要求「联网查证这是否最新」时，带附件的消息与附件回读都被完全禁止搜索，助理只能凭附件内容回答。
- 用户要求「查某个旁聊的记录并联网求证」时，跨会话查阅（无论附件回读还是纯文本查阅）都没有搜索能力。
- 研究型问题需要从多个角度查询、阅读数页原文时，每条消息 3 条查询 / 2 页正文的搜索预算不够用；且一次超时或上游抖动就锁存整条消息不再搜索，与鉴权、额度耗尽同等对待。
- 模型遇到自己不掌握、不确定的外部事实时，行为引导只覆盖「用户明确要求搜索」和「问题明显依赖时效」，模型可以凭印象编造而不查证。
- 用户无法让助理「下载这个公开数据文件再处理」：沙箱工作区无网络，网页正文提取只返回截断文本且不支持文件下载。
- 工作区中批量文档处理、编译等任务常撞上单次 30 秒超时与 16MB 单文件上限；沙箱进程同时完全没有内存上限，在 1.6GB 内存的 VPS 上属于风险缺口。

## Solution

在不改变防注入与越权边界的前提下，系统性地放宽工具权限：

- 搜索授权不再以「消息含附件」「附件回读」「跨会话查阅」为排除条件；凡登录态有效、未命中禁网正则的消息，在以上场景都获得与普通消息相同的五个搜索工具。跨会话查阅仍必须由用户明确提出（ADR 0004 不变）。
- 附件回读与跨会话查阅开放搜索时，向模型附加公开关键词指令：搜索词只含公开信息，不得含附件或来源会话的非公开内容，无法剔除时请用户用公开关键词重述；不做服务端内容级检测。
- 搜索预算上调为每条消息 6 条查询 / 4 页正文 / 1 次垂类目录；批量搜索单批仍最多 3 条；按消息计量，插入消息（steering）按现状重建授权与预算，附件回读同样适用。
- 失败分类：鉴权失败、额度耗尽、被限流仍锁存整条消息不再搜索；超时与上游异常不再锁存，允许模型换关键词重试，每次照扣预算，相同查询去重规则不变；工具文案按分类分别指导。
- 普通网页搜索的行为引导新增第三类触发：回答需要模型不掌握或不确定的外部事实时，先搜索再回答，不凭印象编造；闲聊、改写、总结不搜等约束不变。
- 新增「公开文件下载」工具 `fetch_url`：由宿主进程直接下载公网 URL 并落盘到本会话工作区，返回路径与元信息；模型随后用工作区工具读取和处理。
- 沙箱资源上限调整：`bash` 外层超时放宽到 120 秒（其余工作区工具保持 30 秒），单文件上限放宽到 64MB，进程数上限不变，新增 512MB 地址空间上限。

## User Stories

1. As a user sending an image or document, I want the assistant to search the web in the same reply when I ask it to verify or look up related facts, so that attachment-based questions can be answered with current external evidence.
2. As a user asking about a previously sent attachment (附件回读), I want the assistant to use web search, batch search, vertical search, and page reading during that task, so that follow-up questions about attachments are not limited to the attachment content alone.
3. As a user whose attachment contains private information, I want the assistant to keep attachment content out of search keywords and to ask me for public keywords when that is impossible, so that enabling search does not leak my documents to the search provider.
4. As a user explicitly asking the assistant to read an attachment from another side thread, I want the assistant to be able to search the web during that cross-thread task, so that the evidence source does not restrict the assistant's research ability.
5. As a user explicitly asking the assistant to look up another thread's text history (跨会话纯文本查阅), I want that lookup session to have the same search tools as an ordinary reply, so that questions like「查某旁聊的讨论并联网求证」work consistently with attachment-based lookups.
6. As a user, I want cross-thread history access to still require my explicit request, so that the assistant never reads other threads on its own initiative (ADR 0004 unchanged).
7. As a user who says「不要联网」, I want the no-network rule to keep applying in every scenario including attachment tasks and cross-thread lookups, so that my explicit opt-out is always respected.
8. As a user with a research-heavy question, I want a per-message budget of 6 queries, 4 page reads, and 1 vertical directory lookup, so that multi-angle research and reading several original pages fit in one reply.
9. As a user, I want batch search to stay capped at 3 queries per call while drawing from the shared per-message budget, so that batching does not amplify total outbound queries.
10. As a user inserting a message while a reply is running (steering), I want search authorization and budget to be rebuilt from the inserted text, including during attachment tasks, so that the inserted message's intent (e.g.「别搜了」) takes effect immediately.
11. As a user, I want authorization failures, quota exhaustion, and rate limiting to stop further searches for the rest of that message, so that the assistant does not hammer a failing or exhausted provider.
12. As a user, I want timeouts and transient upstream errors to no longer lock out searching for the whole message, so that one network hiccup does not end all research for that reply.
13. As a user, I want retried searches after transient failures to still consume budget and respect duplicate-query rejection, so that retry freedom cannot turn into unbounded outbound traffic.
14. As a user, I want tool messages to clearly distinguish「搜索暂不可用，可换关键词重试」from「本条消息搜索已停用，请说明未查项」, so that the assistant's explanation matches what actually happened.
15. As a user asking about facts the model may not know, I want the assistant to search before answering rather than guessing from memory, so that answers are grounded in sources instead of confabulation.
16. As a user chatting casually or asking for rewriting and summarizing, I want the assistant to keep not searching, so that latency and provider cost are not spent on tasks that do not need external facts.
17. As a user with source restrictions (来源限制), I want hard source limits and the existing fallback rules to keep working unchanged in all newly enabled scenarios, so that「只查学术来源」never silently becomes a general web search.
18. As a user, I want to give the assistant a public URL to a data file and have it downloaded into the conversation workspace, so that the assistant can then read or process it with workspace tools.
19. As a user, I want `fetch_url` to return the saved path, MIME type, size, and truncation flag, so that the assistant knows what was downloaded and can choose how to handle it.
20. As a user, I want `fetch_url` to refuse non-public URLs — non-HTTP(S) schemes, URLs with credentials, literal IPs, internal hostnames, and any hostname whose DNS resolution includes a non-public IP — so that the tool cannot be used to reach internal services or the host itself.
21. As a user, I want every redirect hop to be re-validated with the same public-address rules, so that a public URL cannot redirect into an internal address.
22. As a user, I want `fetch_url` capped at 20MB per file, 2 downloads per message, and a 30s timeout, so that downloads stay bounded in size, count, and duration.
23. As a user, I want `fetch_url` to require the same login-based authorization and no-network opt-out as web search, so that outbound download permission is governed by one consistent rule.
24. As a user, I want downloaded files to persist in the conversation workspace and be publishable only through the existing export constraints, so that workspace and output-file boundaries stay intact.
25. As a user with long-running workspace tasks, I want `bash` to allow up to 120 seconds per invocation, so that document conversion and batch processing can finish instead of being killed at 30 seconds.
26. As a user generating intermediate artifacts, I want the single-file size cap raised to 64MB, so that downloads, extraction, and compilation intermediates fit; I understand files above the export limit still cannot be published.
27. As the service owner, I want sandboxed processes to have a 512MB address-space cap, so that a runaway tool process cannot exhaust the 1.6GB VPS memory.
28. As the service owner, I want `read`/`edit`/`write` to keep their 30s timeout and the process-count cap to stay at 64, so that only the intended limits are relaxed.
29. As a user stopping a reply, I want abort semantics for searches, downloads, and sandbox execution to keep working, so that「停止回复」immediately stops all outbound and local tool activity.
30. As the second account (lxy), I want the same widened capabilities as the primary account with no sharing of chats, attachments, or workspaces, so that functional parity and data isolation both hold (ADR 0013/0014 unchanged).
31. As the service owner, I want credential handling, user-request-evidence authorization for writes, attachment isolation, and untrusted-content rules to remain exactly as they are, so that this widening does not weaken any injection or exfiltration defense.
32. As the service owner, I want the new permission model, budget values, and download tool recorded as ADRs and glossary terms, so that future sessions can discover why the boundaries are where they are.

## Implementation Decisions

- **Search authorization orchestration (main thread)**: the per-request search authorization is no longer withheld because a message carries attachments, because the request is an attachment task, or because it is a cross-thread lookup. The remaining gates are only: search enabled globally, a valid login-session or trusted-proxy grant, and the no-network text rule. The cross-thread lookup itself must still originate from an explicit user request.
- **Cross-thread plain-text lookup session**: the separate in-memory session used for answering questions about another thread's history now registers the same five search tools and receives the grant and a fresh per-message budget. Web page evidence keeps using the existing ephemeral tool-result replacement mechanism and is never persisted into transcripts (ADR 0012/0020).
- **Public-keyword instruction**: when search is enabled during attachment tasks or cross-thread lookups, an ephemeral instruction is attached to that turn telling the model to use only public keywords and to ask the user for public keywords when private content cannot be excluded. It is attached per turn and not written to persistent history; there is no server-side content inspection of keywords.
- **Search budget**: per-message budget constants become 6 queries, 4 page reads, 1 directory lookup; the batch tool keeps its per-call cap of 3 and the shared-budget accounting. Inserted messages rebuild authorization and budget as they do today, now including attachment tasks.
- **Failure taxonomy**: the per-message latch is set only by authorization, quota, and rate-limit failures. Timeout and upstream failures no longer set the latch; each attempt still consumes budget and duplicate rejection is unchanged. Tool result texts are rewritten per category so retry guidance matches the failure kind.
- **Search behavior guidance**: the ordinary web search tool description gains a third trigger — search before answering when the answer depends on external facts the model does not reliably know — while casual-chat, rewriting, and summarizing exclusions remain.
- **New `fetch_url` tool (public file download)**: executed by the host process, not inside the sandbox and not via AnySearch. It validates the URL (HTTP(S) only, no credentials, no literal IPs or internal hostnames), resolves DNS and requires every resolved address to be public, follows redirects only with per-hop revalidation, enforces a 20MB size cap, a 30s timeout, and 2 downloads per message. The file is written into the conversation workspace's download area; the tool returns the workspace-relative path, MIME type, size, and truncation flag. Authorization mirrors web search (global switch, login grant, no-network rule). PDF/image auto-parsing is not part of this tool.
- **Sandbox resource limits**: the outer execution timeout becomes tool-dependent — 120s for `bash`, 30s for the other three tools. The per-file cap becomes 64MB and the 64-process cap and sanitized error behavior stay unchanged. The planned 512MB address-space cap was dropped after a pre-release Linux check showed `RLIMIT_AS` makes V8 fail at startup (it counts virtual reservations); physical memory stays under kernel OOM and service limits, with a cgroup-based limit deferred.
- **Unchanged boundaries**: no-network text rule, user-request-evidence authorization for goal/thread writes, credential exclusion from memory, per-user data isolation, attachment read-only mounting and evidence separation, untrusted-content handling, and export-file constraints all stay as they are.
- **Documentation**: two new ADRs — one covering search authorization scope, budget, and failure taxonomy; one covering `fetch_url` and sandbox resource limits. The glossary gains「搜索授权」and「公开文件下载」entries, and the「搜索预算」entry is updated to the new values. The handoff document's priority list is updated after implementation lands.
- **Deployment**: implementation and full regression happen locally only; production rollout follows the fixed stop-backup-publish procedure separately.

## Testing Decisions

- **What makes a good test**: assert only external behavior — whether an outbound request was made, how many were made, what the tool result told the model, what file landed in the workspace — never internal state or prompt wording.
- **Primary seam (unchanged)**: the existing HTTP/SSE end-to-end seam with the scripted model and a fake AnySearch server, as already used by the web search integration tests. New cases: attachment message with search, attachment-task search and page reading, cross-thread attachment lookup with search, cross-thread plain-text lookup with search, no-network opt-out in each new scenario, new budget numbers, per-category failure/retry behavior, steering during attachment tasks.
- **Download seam**: a local fake HTTP server plus an injectable DNS resolver at the `fetch_url` boundary, so SSRF rejection (literal IP, internal hostname, DNS resolving to private ranges), per-hop redirect revalidation, size/timeout caps, and authorization are tested without real internet access.
- **Sandbox seam**: the existing workspace-tools test seam that executes the real sandboxed tools on Linux (skipped on macOS), extended to cover the differentiated bash timeout and the new resource limits.
- **Behavior guidance**: the new「search before answering when unsure」trigger is a prompt-level decision and is verified by review and the ADR, not by asserting model behavior in tests.
- Existing web search tests written against the old budget and old failure semantics are updated to the new external behavior; no test may keep passing by depending on the old latch-on-timeout behavior.

## Out of Scope

- Automatic parsing of downloaded public PDFs or images (tracked separately as the public-PDF capability item).
- A total disk quota for conversation workspaces; the gap is recorded as technical debt in the handoff document for a separate decision.
- Session-management tools, in-conversation forgetting, and goal-tracking metric expansion (other capability-gap items).
- Scheduled reminders and proactive push (phase 3).
- Any production deployment, model provider change, or voice work.
- Relaxing any security boundary listed as unchanged above.

## Further Notes

- Builds on ADR 0004 (explicit cross-thread access), 0008 (attachment scoping), 0010/0011/0012 (search authorization and page reading), 0020 (ephemeral turn context); the two new ADRs supersede the parts of 0010 that limited search to non-attachment contexts.
- The existing behavior that queue entries restored after a restart have no in-memory search grant is unchanged.
- `export_file` remains an uncommitted local work site and is not deployed by this effort; downloaded files can only be published through its existing constraints once it ships.
- The 352MB memory cap of the secondary account's service instance is unrelated to, and unaffected by, the new per-sandbox-process address-space cap.
