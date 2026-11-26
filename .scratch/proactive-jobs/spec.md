# 后台工作引擎与通知底座（阶段 2）

Status: ready-for-agent

## Problem Statement

当前个人助理完全处于被动「一问一答」模式：用户无法委托助理按固定时间或周期自动完成检索总结（例如每周五下午 5 点总结 AI 新闻与研报并汇报），也无法设定简单的定时提醒。同时，系统缺少统一的主动通知事件存储与未读提示，导致后台汇报或耗时较长的普通回复完成后，用户若未停留在对应会话，很容易错过结果，也无法为下一阶段的手机原生端主动推送提供可靠的数据底座。

## Solution

在每个账号独立的数据目录中内嵌轻量化后台工作引擎与统一主动通知底座（`proactive.db`）：
- 将周期/一次性后台自主任务、简单定时提醒与目标定期跟进统一建模为「定时任务（Scheduled Job）」，按「助理执行（Agent Run）」与「直接提醒（Direct Reminder）」两种模式运行。
- 用户在对话中明确提出时，助理直接创建定时任务并回显规则与下次执行时间；助理主动提议时，先在对话中以纯文字征求同意，待用户后续轮次确认后再创建。
- 「助理执行」任务在独立后台上下文与独立 1 路后台串行槽中完成（拥有研报级搜索预算、工作区与产出文件能力、只读记忆与目标、自动附带最近 1 次成功汇报作去重参考），完成后仅将最终汇报和产出文件作为带来源标签的助理主动消息追加到主会话；「直接提醒」到点直接发送预设文案到主会话，不消耗模型推理。
- 统一主动通知表记录三类未读事件（定时任务汇报、直接提醒、耗时 ≥ 20 秒且用户未停留在对应会话的前台回复），在 Web 端侧栏与顶栏显示红点，用户打开对应会话即自动标为已读。
- 在 Web 端侧栏「目标」与「长期记忆」之间新增 `/tasks` 页面，支持查看任务与最近 20 次执行记录、暂停/恢复、编辑、删除与「立即试跑一次」（不提供页面手动新建，创建收敛至对话流）。

## User Stories

1. As a user, I want to tell the assistant in chat to summarize AI news and research reports every Friday at 17:00, so that the assistant runs it automatically and posts the report to my Main Thread.
2. As a user, I want to ask the assistant in chat to remind me tomorrow at 09:00 to bring my ID card, so that a direct reminder message is posted to my Main Thread on time without wasting model inference.
3. As a user, I want the assistant to create a Scheduled Job directly when I explicitly request it in the current turn and echo the schedule, next trigger time, and how to cancel it, so that I don't have to click extra confirmation buttons.
4. As a user, I want the assistant to ask me in plain text first when it proactively suggests creating a Scheduled Job without my request, and only create it after I agree in a later turn, so that recurring tasks are never created silently.
5. As a user, I want to schedule jobs using clear structured rules (one-time, daily, weekly with multiple weekdays, monthly with end-of-month clamping) in the server's timezone, so that schedules are predictable and easy to edit.
6. As a user, I want monthly jobs scheduled on the 31st to trigger on the last day of shorter months (such as February 28/29 or April 30), so that monthly reports are never skipped.
7. As a user, I want Agent Run jobs to execute in an isolated background context rather than inside the Main Thread's serial queue, so that long research runs never block my interactive chat or pollute Main Thread context and prefix cache.
8. As a user, I want only the final report and any exported Output Files of a background job to appear in my Main Thread as a proactive assistant message with a clear source label, so that I can read the result cleanly and follow up directly in the Main Thread.
9. As a user, I want proactive messages in the Main Thread to appear without any fake user message bubble, so that the conversation history remains truthful.
10. As a user, I want recurring Agent Run jobs to receive the most recent successful report as read-only reference automatically, so that weekly digests avoid repeating last week's news.
11. As a user, I want background Agent Run jobs to have a higher research-grade search budget (12 search queries, 8 web pages, 4 public file downloads) plus sandbox workspace and file export, so that multi-source research reports can be completed reliably.
12. As a user, I want background Agent Run jobs to read my Long-Term Memory, Goals, and Fact Records, while being strictly prevented from silently modifying memory, modifying goals, or recursively creating/editing Scheduled Jobs, so that unattended runs stay safe.
13. As a user, I want background Agent Run jobs to follow my account's current Default Model automatically, so that when the Administrator updates the Default Model, scheduled jobs use the new model without manual reconfiguration.
14. As a user, I want background jobs to share a dedicated 1-slot serial background lane separate from the 2 interactive reply slots, so that background work never starves interactive threads.
15. As a user, I want each Agent Run to have a 5-minute total timeout, so that a stuck run cannot wedge the background lane indefinitely.
16. As a user, I want failed Agent Runs to retry automatically up to 2 times with backoff and, if still failing, post a concise desensitized failure notice to my Main Thread, so that failures are never silently swallowed.
17. As a user, I want missed schedules caused by a server restart to catch up once if within a 1-hour grace window, and be skipped (recorded as skipped and advanced to the next cycle) if older than 1 hour, so that stale reminders don't flood my chat after maintenance.
18. As a user, I want to ask the assistant in chat to list, edit, pause, resume, or cancel my Scheduled Jobs, so that I can manage everything conversationally.
19. As a user, I want to open a dedicated `/tasks` page in the sidebar between Goals and Long-Term Memory, so that I can inspect all active, paused, and completed one-shot jobs at a glance.
20. As a user, I want `/tasks` to show each job's schedule, next trigger time, and its latest 20 execution records (status, duration, error summary), so that I can audit whether jobs succeeded or failed.
21. As a user, I want to pause, resume, edit (title, schedule, prompt or reminder text), or delete a job from `/tasks`, without a manual create button on the page, so that job creation stays converged in chat while maintenance is effortless.
22. As a user, I want editing a job to immediately recompute its next trigger time while letting any already in-flight run finish with its launch snapshot, so that edits take effect cleanly without corrupting running work.
23. As a user, I want a "Run Now" (立即试跑一次) button on `/tasks` that runs the job in the background, posts the report to the Main Thread labeled as a manual test run, and records it in history without changing the next scheduled trigger time, so that I can test my research prompt anytime.
24. As a user, I want "Run Now" to reject duplicate concurrent triggers while the same job is already running, so that accidental double-clicks don't duplicate work.
25. As a user, I want completed one-shot jobs to remain visible in `/tasks` as completed (and not count toward the 50 active job cap) until I delete them, so that I can verify they ran.
26. As a user, I want each account to have a cap of 50 active Scheduled Jobs and retain the latest 20 run records per job, so that storage and memory stay bounded on the 1.6 GB VPS.
27. As a user, I want Proactive Notifications to be recorded in per-account `proactive.db` for scheduled job reports, direct reminders, and foreground replies that take at least 20 seconds and finish while I am not actively viewing that thread, so that I never miss important completions.
28. As a user, I want to see unread notification indicators in the sidebar and top bar, and have notifications for a thread automatically marked as read when I open or view that thread, so that unread badges stay accurate without manual dismissal.
29. As a user, I want my Scheduled Jobs, run history, and Proactive Notifications to be strictly isolated per account (`assistant` vs `lxy`) and included in per-account data directories for backup, so that accounts never leak data to each other.

## Implementation Decisions

- **Unified Domain Model & Storage**: Introduce a per-account SQLite store (`proactive.db` inside each account's data directory) containing three tables: `scheduled_jobs`, `job_runs`, and `notifications`. Enforce at most 50 active (`enabled`) jobs per account; prune `job_runs` to keep only the latest 20 records per job without touching Main Thread transcript messages.
- **Structured Schedule Engine**: Compute `next_run_at` strictly in `ASSISTANT_TIME_ZONE` (defaulting to local/configured timezone) across four schedule kinds: `once` (`runAt`), `daily` (`time`), `weekly` (`weekdays` 1..7 + `time`), and `monthly` (`dayOfMonth` 1..31 clamped to month length + `time`). No raw 5-field cron strings.
- **Execution Isolation & Concurrency**: Run a lightweight in-process scheduler per account backed by a dedicated 1-slot serial background lane (independent of the 2-slot interactive `ReplySlots`).
  - `direct_reminder`: append the stored reminder text directly to the Main Thread as a proactive message and create a notification; no model call.
  - `agent_run`: open an isolated ephemeral Pi session using the account's current Default Model, a 5-minute total abort timeout, an expanded research search budget (12 queries, 8 pages, 1 vertical directory lookup, 4 public downloads), Bubblewrap workspace + `export_file`, and read-only memory/goal tools. Do not register write-memory, write-goal, or job-management tools in background sessions. Inject the latest 1 successful run's final report text as read-only reference for recurring jobs.
- **Retry & Missed-Schedule Grace Window**:
  - On `agent_run` failure (timeout, model/upstream error), retry automatically up to 2 times with exponential backoff (e.g. 2 min, 10 min; configurable/zeroed in tests). If all retries fail, append a concise desensitized failure message to the Main Thread and create a failure notification.
  - On scheduler tick/startup, if a job's `next_run_at` is in the past by ≤ 1 hour, run it once as catch-up; if older than 1 hour, record a `skipped` run and advance `next_run_at` to the next future occurrence (or mark `completed` for `once`).
- **Proactive Messages in Main Thread**: Extend the Main Thread transcript and snapshot contract to support proactive assistant messages with no preceding user prompt, carrying source metadata (`kind`: `scheduled_report` | `manual_test_run` | `direct_reminder` | `scheduled_failure`, `jobId`, `jobTitle`, `runId`) and optional exported Output Files. Broadcast new proactive messages over the existing Main Thread SSE stream.
- **Foreground Long-Reply Notifications**: Hook interactive thread completion/failure: when `durationMs >= 20_000` and the thread has no active foreground SSE viewer at completion time, insert a `long_reply` notification into `proactive.db` with a deduplication key per `requestId`.
- **Conversational Tool & Authorization**: Register a `manage_scheduled_jobs` tool on interactive sessions supporting `list`, `create`, `update`, `pause`, `resume`, and `delete`. Write actions require explicit authorization from the current user turn; system instructions direct the model to echo the schedule and next run time on creation, and to ask in plain text before creating unrequested jobs.
- **HTTP API Contract**: Add account-scoped routes under the existing authenticated session prefix:
  - `GET /api/tasks` (jobs + recent runs summary), `GET /api/tasks/:id/runs`
  - `PATCH /api/tasks/:id` (edit title/schedule/prompt/reminderText or toggle enabled)
  - `DELETE /api/tasks/:id`
  - `POST /api/tasks/:id/run` (manual test run; rejects `409` if already running)
  - `GET /api/notifications` (unread count + recent notifications)
  - `POST /api/notifications/read` (mark read by `threadId` or `ids`)
  - Broadcast lightweight notification-count updates over SSE or refresh on notification events.
- **Web UI**: Add `/tasks` to the unified SPA, placed in the sidebar navigation between Goals (`/goals`) and Long-Term Memory (`/memory`). Support viewing active/paused/completed jobs, expanding recent 20 runs, inline/modal editing, pause/resume, delete, and "Run Now" (no manual create button). Render source badges on proactive messages in the Main Thread and unread red dots on the topbar menu / sidebar Main Thread & Tasks links; auto-mark read when viewing the target thread. Keep CSS free of `:has()` and Media Queries Level 4 range syntax.

## Testing Decisions

- Good tests verify externally observable behavior through the highest practical seams (HTTP/SSE API, SQLite persistence across restarts, and Chromium E2E), without asserting internal private helpers.
- **Unit seam**: Pure schedule calculation tests covering `once`, `daily`, `weekly`, `monthly` (including Feb 28/29 and 30-day month clamping), timezone boundaries, and 1-hour missed-schedule grace window.
- **HTTP/SSE integration seam** (prior art: existing `test/main-thread.test.ts`, `test/goals.test.ts`, `test/output-files.test.ts`): Start the server against a temporary data dir with injectable clock, fake Pi session, and fake search client; verify:
  - Conversational job creation, listing, editing, pausing, and deletion via tool calls
  - `direct_reminder` delivery to Main Thread without model calls
  - `agent_run` execution in isolated context, research budget enforcement, read-only tool boundary (no memory/goal/job writes), previous report injection, Output File attachment, and Main Thread SSE delivery
  - Failure retry (2x) + failure notice in Main Thread, and missed-schedule catch-up vs skip
  - Manual "Run Now" not shifting `next_run_at` and rejecting concurrent re-entry (`409`)
  - Foreground reply `>= 20s` off-thread notification creation and auto-read endpoint
  - Persistence across server restart and 50 active job cap / 20 run retention pruning
- **Browser E2E seam** (prior art: existing Chromium tests): Verify `/tasks` sidebar position (between Goals and Memory), job edit / pause / Run Now, proactive message source badge in Main Thread, and unread badge clearing on opening Main Thread.

## Out of Scope

- Native Android / Mac clients and `/api/client/v1/*` Bearer token auth (Stage 3).
- External push channels such as email, Bark, or Webhooks (explicitly declined).
- Quiet Hours / Do Not Disturb (DND) delivery suppression (deferred to Stage 3 mobile push layer).
- Realtime interruptible voice interaction (Stage 4).
- Manual job creation form on `/tasks` (creation remains in chat).

## Further Notes

- Related ADRs: ADR 0032 (`0032-background-job-execution-and-isolation.md`), ADR 0033 (`0033-scheduled-jobs-and-task-management.md`), ADR 0034 (`0034-proactive-messages-and-notification-events.md`).
- Keep incremental memory well under 20 MB per account on the 1.6 GB VPS; do not add new external runtime dependencies or Nginx changes.
