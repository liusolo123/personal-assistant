# P1 能力缺口补齐：模型自主跨会话查阅、对话内单条忘记、通用事实记录与追踪口径、公网 PDF 正文读取

Status: ready-for-agent

## Problem Statement

当前助理在日常高频使用中存在四类明确的能力缺口：

- **跨会话查阅受限于固定句式**：用户想让助理查某个旁聊的历史时，只能按严格正则句式触发；模型既无法列出已有会话，也无法在自然对话中主动按需查阅指定会话的相关片段。
- **长期记忆无法在对话中忘记**：用户只能打开 `/memory` 页面手动点击「忘记」；在聊天里说“忘掉我以前住在北京这条记忆”时，助理没有对应工具可执行不可撤销忘记。
- **目标追踪与记录被写死为跑步专用**：底层记录只支持 `run`/`outdoor`/`treadmill`/`strength` 四类且没有数值和单位字段，追踪项只支持 `weekly_runs`（每周跑步次数）和三种跑步口径，导致体重、阅读时长、睡眠、力量训练次数等日常指标无法结构化记录与追踪。
- **网页正文读取拒绝公网 PDF**：用户发送论文或报告的公网 PDF 链接时，`read_web_page` 直接拒绝 `.pdf` 链接，用户不得不手动下载后再作为附件上传。

## Solution

在不弱化防注入、防 SSRF、多账号隔离和用户手动控制边界的前提下，补齐上述四项能力：

- **只读会话目录与模型自主跨会话查阅**：新增 `list_threads`（只读目录，不含正文）与 `read_thread_history`（按会话 ID 和关键词查阅相关文本片段），移除旧的入队前固定句式正则拦截；改名、归档、恢复仍严格保留为人工界面操作。查阅片段走临时上下文隔离，不写入当前会话历史，每条消息施加查阅预算上限，回答标明来源会话。
- **对话内单条忘记长期记忆**：在长期记忆写入工具中新增单条 `forget` 操作，仅允许用户本轮明确要求（`requested`），严禁自动忘记且不提供批量清空；表述含糊或命中多条时先追问确认；复用现有不可撤销清理、版本冲突校验与全局 `forgottenAt` 水位线。
- **通用事实记录与三类可扩展追踪口径**：将现有训练记录统一演进为通用**事实记录（Fact Record）**，无损保留既有四类运动编码，并支持任意用户语言短类别与可选结构化数值+单位；追踪项扩展为 `weekly_count`（周期计次）、`weekly_sum`（周期累计）、`value_trend`（数值趋势）三种统计方式，以类别集合与可选单位作为统计口径，沿用按周归属、暂停/恢复与改口径重算历史规则；`/goals` 页面同步展示三类追踪项统计与通用事实记录，不提供页面手动新增/编辑/删除通用记录表单。
- **网页正文读取支持公网 PDF**：`read_web_page` 放开 `.pdf` 及 `/pdf/` 特征链接，不发给 AnySearch，改为宿主进程复用公网地址与全量 DNS SSRF 校验直接拉取字节流（不落盘工作区），交由现有受限 PDF 解析 Worker 提取纯文本并进入临时上下文隔离，与普通网页共用每消息 4 页预算。

## User Stories

1. As a user, I want the assistant to list my main thread and side threads (titles, states, busy flags, without message bodies), so that it can identify which thread I am referring to in natural conversation.
2. As a user, I want to ask about a previous discussion in another side thread using natural phrasing rather than rigid command syntax, so that cross-thread lookup works smoothly.
3. As a user, I want the assistant to look up relevant text excerpts from an archived side thread without restoring it first, so that archived history stays accessible.
4. As a user, I want cross-thread lookup results to stay ephemeral for that reply and never be copied into the current thread's persistent transcript, so that threads remain independent and context does not bloat.
5. As a user, I want cross-thread lookup to be bounded per message (at most 2 threads per message, at most 4 excerpts per lookup), so that the model cannot scan all my threads in one turn.
6. As a user, I want the assistant to state which source thread it used when answering from another thread, so that provenance is always clear.
7. As a user, I want the old 18-character literal-copy hard failure to be removed from cross-thread replies, so that helpful paraphrases and requested quotes are not rejected unexpectedly.
8. As a user, I want cross-thread lookup to read text history only and never automatically read attachments from another thread, so that attachment isolation stays intact.
9. As a user, I want thread renaming, archiving, and restoring to remain manual UI actions with no model tools, so that the assistant cannot reorganize or lock my threads.
10. As a user, I want to ask the assistant in chat to forget a specific long-term memory entry, so that I do not have to switch to the memory page for a single deletion.
11. As a user, I want in-chat forgetting to accept only a single visible entry reference with an explicit user request (`requested`), so that the model can never automatically forget memories or wipe all memories at once.
12. As a user, I want the assistant to ask for clarification when my forget request is ambiguous or could match multiple entries, so that the wrong memory is not permanently erased.
13. As a user, I want in-chat forgetting to reuse the exact same irreversible deletion, undo-record scrubbing, version conflict check, and global `forgottenAt` watermark as the memory management page, so that forgotten facts are not silently re-learned from old messages.
14. As a user, I want to record non-running facts in chat—such as weight (`68.5 kg`), reading (`45 分钟`), sleep (`7.5 小时`), or swimming—alongside existing running and strength workouts, so that one unified goal system tracks my daily life.
15. As a user, I want all my existing workout records and weekly running trackers to migrate seamlessly without losing history, pauses, or goal links, so that upgrading is lossless.
16. As a user, I want to create and track weekly count trackers (`weekly_count`) for any category set—such as weekly strength sessions or weekly reading sessions—so that habit tracking is not limited to running.
17. As a user, I want to create and track weekly sum trackers (`weekly_sum`) for numeric records with a matching unit—such as weekly reading minutes or weekly running kilometers—so that cumulative effort is totaled per week.
18. As a user, I want to create and track value trend trackers (`value_trend`) for metrics like weight or sleep duration, seeing the latest value, recent records, and an objective direction only when at least 3 comparable records exist, without the assistant assuming higher or lower is better.
19. As a user, I want new category names to stay concise in my own language (with whitespace/NFC/case normalization) while keeping the four built-in workout codes compatible, so that records are easy to read and reuse.
20. As a user, I want unit matching to normalize unambiguous synonyms (such as `公斤` to `kg`, `公里` to `km`, `min` to `分钟`, `h`/`hr` to `小时`) without silently converting across different units (such as `斤` to `kg`), so that statistics stay faithful and free of hidden rounding.
21. As a user, I want records missing a numeric value or having a mismatched unit to be excluded from numeric trackers rather than guessed, so that tracker numbers remain trustworthy.
22. As a user, I want assistant-proposed new trackers or rule changes across all three metric types to continue using the yes/no confirmation card, while explicit clear user requests take effect directly, so that confirmation rules stay consistent.
23. As a user, I want the `/goals` page to display all three tracker types (weekly count, weekly sum, value trend) and show the category, numeric value, and unit of general fact records, without adding manual web forms to create, edit, or delete general records, so that chat remains the single entry point for recording.
24. As a user, I want to paste a public PDF URL (whether ending in `.pdf` or containing `/pdf/` such as arXiv links) and have `read_web_page` extract its readable text directly, so that I do not have to download and re-upload public PDFs.
25. As a user, I want public PDF fetching in `read_web_page` to bypass AnySearch and use host-side public-URL validation, full DNS public-IP checks, and per-hop redirect revalidation without writing files to the workspace, so that SSRF boundaries and workspace cleanliness are preserved.
26. As a user, I want public PDF reads to enforce a 20 MB download cap, 30s fetch timeout, and 15s bounded-worker parse timeout, share the per-message 4-page reading budget, and stay in ephemeral turn context, so that memory and token usage stay bounded on the 1.6 GB VPS.
27. As a user, I want the `read_web_page` tool description to accurately state the 4-page per-message budget instead of the outdated 2-page wording, so that model behavior matches actual limits.

## Implementation Decisions

- **Read-only thread directory and cross-thread lookup (ADR 0029)**:
  - Register two new read-only tools on ordinary sessions: `list_threads` (returns main thread plus active/archived/proposed side threads with `id`, `title`, `state`, and `busy`, never message bodies) and `read_thread_history` (takes `threadId` and `keywords`, searches the target thread's stored user/assistant text messages, returns up to 4 relevant excerpts).
  - Enforce a per-request budget of at most 2 distinct target threads per message (reset on steering/new request). Reject reading the current thread (directing the model to `recall_current_thread`) or proposed/missing threads.
  - Deliver retrieved excerpts via the same ephemeral `context` hook pattern used by `recall_current_thread` and `read_web_page`: the persisted tool result is a short placeholder, while the actual excerpts are injected only into the current turn's model call with an untrusted-history framing and cleared when the request finishes.
  - Remove the pre-enqueue fixed-regex interception path in the main thread orchestrator so cross-thread questions run naturally inside the current thread. Do not add rename, archive, or restore tools.

- **In-chat single-entry memory forget (ADR 0029)**:
  - Extend the memory store with a version-checked `forgetByTarget` entry point that verifies the target entry still matches the version shown to the model (returning `conflict` if stale) and delegates to the existing irreversible `forget` commit path (removing the entry, invalidating matching undo records, advancing `forgottenAt`).
  - Extend `write_long_term_memory` operation union with `{ kind: "forget", ref }`. Require `basis.kind === "requested"` (reject `automatic` with an explicit error receipt). Make `kind` and `text` optional at the schema level for `forget` (or model-validated per operation) so forgetting only needs `operation` and `basis`.
  - Update tool description to instruct the model to forget only on explicit user request, ask for clarification when ambiguous or matching multiple entries, and briefly confirm the irreversible deletion after success.

- **Generalized fact records and trackers (ADR 0030)**:
  - Migrate the goals SQLite database atomically from `user_version = 1` to `user_version = 2`:
    - Rebuild `workouts` removing the 4-value `CHECK` on `activity` (enforcing non-empty trimmed length <= 40), and adding nullable `value REAL` and `unit TEXT` columns.
    - Rebuild `trackers` and `tracker_proposals` to support `metric IN ('weekly_count', 'weekly_sum', 'value_trend')`, `categories TEXT NOT NULL` (JSON array of normalized category keys), and nullable `unit TEXT` (keeping `rule` compatible or derived for legacy API consumers where helpful).
    - Losslessly map existing `weekly_runs` trackers and proposals: `all -> ["run","outdoor","treadmill"]`, `outdoor -> ["outdoor"]`, `treadmill -> ["treadmill"]`, `metric -> "weekly_count"`.
  - Normalize categories: preserve exact built-in codes (`run`, `outdoor`, `treadmill`, `strength`); normalize custom categories via trim + NFC + ASCII lowercase (while keeping display label clean). Normalize units via an explicit synonym table (`kg`/`公斤` -> `kg`, `km`/`公里` -> `km`, `min`/`分钟` -> `分钟`, `h`/`hr`/`小时` -> `小时`, plus trim/NFC/ASCII lowercase); never perform cross-unit arithmetic conversion.
  - Compute tracker views per metric:
    - `weekly_count`: Monday–Sunday count of non-paused matching records per week (identical to existing weekly behavior).
    - `weekly_sum`: Monday–Sunday sum of `value` for non-paused matching records with non-null `value` and matching normalized `unit` (rounded cleanly to avoid floating-point noise).
    - `value_trend`: ordered list of non-paused matching records with non-null `value` and matching normalized `unit`, exposing `latest`, recent points, and `direction` (`increasing` | `decreasing` | `mixed` | `insufficient`) computed over the latest 3 comparable points only when >= 3 exist.
  - Update goal tools (`query_goals`, `save_goal_record`, `manage_goals`) to support custom categories, optional `value` + `unit`, listing existing categories, querying all three tracker types, and creating/updating/proposing trackers with `metric`, `categories`, and optional `unit`.
  - Update the goals HTTP snapshot API and React `/goals` views to render all three tracker types and display fact records' category, value, and unit. Do not add manual web forms for creating, editing, or deleting general fact records.

- **Public PDF reading in `read_web_page` (ADR 0031)**:
  - Extract a shared host-side public byte-fetching helper from the public file download module that performs the exact same URL validation, full DNS public-IP resolution check, per-hop redirect revalidation, 20 MB cap, and 30s timeout, returning `{ bytes, mime, finalUrl, truncated }` in memory without writing to the workspace.
  - In `read_web_page`, allow `.pdf` URLs instead of rejecting them. Route URLs whose pathname ends with `.pdf` or contains `/pdf/` directly to the host-side public byte fetcher (never sending PDF URLs to AnySearch). Verify the response is PDF (`application/pdf` MIME or `%PDF-` header) and parse it via the existing bounded document worker (`readDocument("pdf", bytes, signal)`, 15s timeout, 192 MB heap limit).
  - Truncate extracted PDF text to the same character budget as extracted web pages, store it in `pageEvidence` for ephemeral turn-only delivery, and deduct from the shared 4-page per-message budget. Update the tool description from "两页" to "四页".

## Testing Decisions

- **What makes a good test**: Assert external observable behavior—HTTP responses, SSE streams, tool results, persisted SQLite state across restarts, and rendered UI data—rather than internal helper structure or prompt phrasing.
- **Primary seams (reusing existing seams)**:
  - **Main-thread HTTP/SSE seam with scripted model**: test `list_threads`, `read_thread_history` (active and archived threads, ephemeral non-persistence in JSONL, 2-thread budget cap, rejection of current/missing thread), and absence of rename/archive/restore tools.
  - **Memory HTTP/SSE seam**: test in-chat `forget` with `requested` basis (entry removed, undo history scrubbed, `forgottenAt` blocks re-learning from older evidence), rejection of `automatic` forget, and version-conflict protection.
  - **Goal SQLite & HTTP/SSE seam**: test atomic `v1 -> v2` migration preserving existing workouts/trackers/pauses/proposals; recording general facts with custom categories, values, and normalized units; `weekly_count`, `weekly_sum`, and `value_trend` statistics (including unit mismatch exclusion, pause exclusion, and 3-point trend direction); proposal accept/decline flow for new metrics.
  - **Web-search + injected public fetch seam**: test `read_web_page` with a real PDF fixture served from a local fake HTTP server plus injectable DNS resolver—verifying `.pdf` and `/pdf/` URLs bypass AnySearch, extract text ephemerally, deduct from the 4-page budget, enforce SSRF/private-IP rejection, and reject non-PDF responses cleanly.
- **Prior art**: Existing test suites for main-thread flows, memory store/tool, goals store/tool, web search, and `fetch_url` SSRF checks.

## Out of Scope

- Exposing thread rename, archive, or restore tools to the model (remain manual UI actions).
- Adding manual web UI forms on `/goals` to create, edit, or delete general fact records.
- Bulk/clear-all memory forgetting or automatic memory forgetting.
- Cross-unit arithmetic conversion (e.g., `斤` to `kg`, `小时` to `分钟`) or custom tracker formulas / daily-monthly period switching.
- Scheduled reminders and proactive push notifications (Phase 3).
- Production VPS deployment (local implementation and full verification only).

## Further Notes

- Grounded in ADR 0029, ADR 0030, ADR 0031, and updated terms in `docs/GLOSSARY.md`.
- Follows `AGENTS.md` constraints: erasable TypeScript syntax (Node strip-only), no `any`, no inline imports, no deletion of legacy M0 files.
