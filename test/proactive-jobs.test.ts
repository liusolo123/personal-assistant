// Covers Stage 2 proactive scheduled jobs, background execution, notifications, and /tasks UI.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { listenMainThread } from "../src/main-thread/http.ts";
import {
	computeNextRunAt,
	describeSchedule,
	formatLocalDateTime,
	parseOnceRunAt,
	parseSchedule,
} from "../src/main-thread/proactive-schedule.ts";
import { maxActiveJobs, maxRunsPerJob, ProactiveStore } from "../src/main-thread/proactive-store.ts";
import { scheduledJobsTool } from "../src/main-thread/proactive-tool.ts";
import { ThreadDirectory } from "../src/main-thread/thread-directory.ts";
import { Browser, CHROMIUM } from "./browser-support.ts";
import { markPersonaInitialized } from "./persona-support.ts";

function fakeSession(manager: SessionManager, onPrompt: (text: string) => Promise<string> | string): AgentSession {
	const listeners = new Set<(event: unknown) => void>();
	const emit = (event: unknown) => {
		for (const listener of listeners) listener(event);
	};
	return {
		model: { name: "fake-model", input: ["text"] },
		thinkingLevel: "off",
		autoCompactionEnabled: false,
		agent: { transformContext: undefined },
		setAutoCompactionEnabled() {},
		setAutoRetryEnabled() {},
		setModel: async () => {},
		setThinkingLevel() {},
		clearQueue() {},
		steer: async () => "ignored",
		abort: async () => {},
		dispose() {},
		subscribe(listener: (event: unknown) => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		async prompt(text: string, opts?: { preflightResult?: (d: string) => void }) {
			opts?.preflightResult?.("started");
			emit({ type: "agent_start" });
			const userMsg = { role: "user" as const, content: text, timestamp: Date.now() };
			emit({ type: "message_end", message: userMsg });
			manager.appendMessage(userMsg);
			const reply = await onPrompt(text);
			const assistantMsg = {
				role: "assistant" as const,
				content: [{ type: "text" as const, text: reply }],
				stopReason: "stop" as const,
				timestamp: Date.now(),
				api: "fake",
				provider: "fake",
				model: "fake-model",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			manager.appendMessage(assistantMsg);
			emit({ type: "message_end", message: assistantMsg });
			emit({ type: "agent_end" });
		},
	} as unknown as AgentSession;
}

describe("proactive schedule calculation", () => {
	const tz = "Asia/Shanghai";

	test("computes once, daily, weekly, and monthly (with short-month clamping)", () => {
		const base = parseOnceRunAt("2026-01-31T10:00", tz);
		assert(base !== null);

		// Once: future ok, past returns null
		const once = parseSchedule({ kind: "once", runAt: "2026-01-31T12:30" }, tz);
		assert(once);
		assert.equal(formatLocalDateTime(computeNextRunAt(once, base, tz) as number, tz), "2026-01-31T12:30");
		assert.equal(computeNextRunAt(once, (parseOnceRunAt("2026-01-31T12:30", tz) as number) + 1, tz), null);

		// Daily: later today vs tomorrow
		const dailyLater = computeNextRunAt({ kind: "daily", time: "17:00" }, base, tz);
		assert.equal(formatLocalDateTime(dailyLater as number, tz), "2026-01-31T17:00");
		const dailyNext = computeNextRunAt({ kind: "daily", time: "09:00" }, base, tz);
		assert.equal(formatLocalDateTime(dailyNext as number, tz), "2026-02-01T09:00");

		// Weekly: Friday 17:00 from Saturday 2026-01-31 -> Friday 2026-02-06
		const weekly = parseSchedule({ kind: "weekly", weekdays: [5], time: "17:00" }, tz);
		assert(weekly);
		assert.equal(describeSchedule(weekly), "每周五 17:00");
		const nextFri = computeNextRunAt(weekly, base, tz);
		assert.equal(formatLocalDateTime(nextFri as number, tz), "2026-02-06T17:00");

		// Monthly 31st: Jan 31 10:00 -> Feb 28 09:00 (non-leap year 2026) -> Apr 30
		const monthly31 = { kind: "monthly" as const, dayOfMonth: 31, time: "09:00" };
		const feb = computeNextRunAt(monthly31, base, tz);
		assert.equal(formatLocalDateTime(feb as number, tz), "2026-02-28T09:00");
		// Leap year 2028 Feb 29
		const jan2028 = parseOnceRunAt("2028-01-31T10:00", tz) as number;
		const feb2028 = computeNextRunAt(monthly31, jan2028, tz);
		assert.equal(formatLocalDateTime(feb2028 as number, tz), "2028-02-29T09:00");
	});
});

describe("proactive store caps and conversational tool", () => {
	test("enforces 50 active job cap, excludes completed/paused jobs, and prunes run history to 20", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "assistant-proactive-store-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		let nowMs = parseOnceRunAt("2026-11-26T10:00", "Asia/Shanghai") as number;
		const store = new ProactiveStore(dir, "Asia/Shanghai", () => nowMs);
		t.after(() => store.close());

		const ids: string[] = [];
		for (let i = 0; i < maxActiveJobs; i++) {
			const res = store.createJob({
				title: `任务 ${i + 1}`,
				mode: "direct_reminder",
				schedule: { kind: "daily", time: "18:00" },
				reminderText: `提醒 ${i + 1}`,
			});
			assert.equal(res.kind, "created");
			ids.push(res.job.id);
		}
		// 51st active job rejected
		const overflow = store.createJob({
			title: "超限任务",
			mode: "direct_reminder",
			schedule: { kind: "daily", time: "18:00" },
			reminderText: "超限",
		});
		assert.equal(overflow.kind, "limit");

		// Pausing one frees a slot
		const paused = store.updateJob(ids[0], { status: "paused" });
		assert.equal(paused.kind, "updated");
		const created = store.createJob({
			title: "补位任务",
			mode: "direct_reminder",
			schedule: { kind: "once", runAt: "2026-11-26T12:00" },
			reminderText: "一次性提醒",
		});
		assert.equal(created.kind, "created");

		// Completing the one-shot job frees a slot too
		store.advanceScheduleAfterTrigger(created.job, nowMs + 7_200_000);
		assert.equal(store.getJob(created.job.id)?.status, "completed");
		assert.equal(store.activeJobCount(), maxActiveJobs - 1);

		// Run pruning keeps only latest 20
		for (let i = 0; i < 25; i++) {
			nowMs += 1000;
			const run = store.startRun(ids[1], "manual", null);
			store.finishRun(run.id, ids[1], { status: "succeeded", attempts: 1, durationMs: 100 });
		}
		assert.equal(store.listRuns(ids[1], 50).length, maxRunsPerJob);
	});

	test("manage_scheduled_jobs tool creates, lists, pauses, updates, and deletes jobs", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "assistant-proactive-tool-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const nowMs = parseOnceRunAt("2026-11-26T10:00", "Asia/Shanghai") as number;
		const store = new ProactiveStore(dir, "Asia/Shanghai", () => nowMs);
		t.after(() => store.close());

		let activeInput: { requestId: string; text: string } | undefined = {
			requestId: "r1",
			text: "每周五下午5点帮我总结AI新闻和研报",
		};
		const tool = scheduledJobsTool(store, () => activeInput);
		const ctx = {} as never;

		const created = await tool.execute(
			"c1",
			{
				action: "create",
				title: "每周 AI 新闻与研报",
				mode: "agent_run",
				schedule: { kind: "weekly", weekdays: [5], time: "17:00" },
				prompt: "搜索并总结本周 AI 新闻与研报",
			},
			undefined,
			undefined,
			ctx,
		);
		assert.equal(created.isError, false);
		const jobs = store.listJobs();
		assert.equal(jobs.length, 1);
		const jobId = jobs[0].id;

		// Pause
		const paused = await tool.execute("c2", { action: "pause", id: jobId }, undefined, undefined, ctx);
		assert.equal(paused.isError, false);
		assert.equal(store.getJob(jobId)?.status, "paused");

		// Reject write when no user turn
		activeInput = undefined;
		const rejected = await tool.execute("c3", { action: "delete", id: jobId }, undefined, undefined, ctx);
		assert.equal(rejected.isError, true);
		assert.equal(store.listJobs().length, 1);

		// Delete with user turn
		activeInput = { requestId: "r2", text: "取消这个任务" };
		const deleted = await tool.execute("c4", { action: "delete", id: jobId }, undefined, undefined, ctx);
		assert.equal(deleted.isError, false);
		assert.equal(store.listJobs().length, 0);
	});
});

describe("proactive runner, HTTP API, notifications, and persistence", () => {
	test("runs direct reminders, agent runs with dedup reference, retries, grace window, manual run, and long-reply notifications", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "assistant-proactive-e2e-"));
		markPersonaInitialized(dir);
		t.after(() => rm(dir, { recursive: true, force: true }));

		let nowMs = parseOnceRunAt("2026-11-26T16:59", "Asia/Shanghai") as number;
		const seenPrompts: string[] = [];
		let failCount = 0;
		let holdManual: (() => void) | undefined;
		let manualRunning: (() => void) | undefined;

		const directory = await ThreadDirectory.open({
			dataDir: dir,
			timeZone: "Asia/Shanghai",
			now: () => nowMs,
			onFatal: (error) => {
				throw error;
			},
			openSession: async (manager) =>
				fakeSession(manager, async () => {
					// Simulate a 25s foreground reply
					nowMs += 25_000;
					return "长回复完成内容";
				}),
			proactive: {
				disableAutoStart: true,
				retryDelaysMs: [0, 0],
				runAgent: async ({ job, prompt, trigger }) => {
					seenPrompts.push(prompt);
					if (job.title === "必败任务") {
						failCount++;
						throw new Error("upstream 503");
					}
					if (trigger === "manual" && holdManual) {
						manualRunning?.();
						await new Promise<void>((resolve) => {
							const done = holdManual;
							holdManual = () => {
								done?.();
								resolve();
							};
						});
					}
					return { text: `汇报内容（第 ${seenPrompts.length} 次）`, modelName: "test-model" };
				},
			},
		});
		const server = await listenMainThread(directory, 0);
		t.after(async () => {
			server.close();
			await directory.close();
		});
		const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

		const store = directory.proactive;
		const runner = directory.proactiveRunner;
		assert(store && runner);

		// 1. Direct reminder (one-shot)
		const reminderRes = store.createJob({
			title: "带身份证",
			mode: "direct_reminder",
			schedule: { kind: "once", runAt: "2026-11-26T17:00" },
			reminderText: "明天出门记得带身份证！",
		});
		assert.equal(reminderRes.kind, "created");

		// 2. Recurring weekly agent job
		const weeklyRes = store.createJob({
			title: "AI 研报周报",
			mode: "agent_run",
			schedule: { kind: "weekly", weekdays: [4], time: "17:00" }, // 2026-11-26 is Thursday (4)
			prompt: "总结本周 AI 新闻",
		});
		assert.equal(weeklyRes.kind, "created");

		// Advance clock to 17:00 and tick
		nowMs = parseOnceRunAt("2026-11-26T17:00", "Asia/Shanghai") as number;
		await runner.tick();
		await runner.drain();

		assert.equal(store.getJob(reminderRes.job.id)?.status, "completed");
		assert.equal(seenPrompts.length, 1);

		// Verify Main Thread has both proactive messages without fake user text
		const snap = (await (await fetch(`${base}/api/main`)).json()) as {
			requests: {
				proactive?: { kind: string; jobTitle: string };
				user: { text: string | null };
				replies: { text: string }[];
			}[];
		};
		assert.equal(snap.requests.length, 2);
		assert.equal(snap.requests[0].proactive?.kind, "direct_reminder");
		assert.equal(snap.requests[0].user.text, null);
		assert.equal(snap.requests[0].replies[0].text, "明天出门记得带身份证！");
		assert.equal(snap.requests[1].proactive?.kind, "scheduled_report");
		assert.equal(snap.requests[1].replies[0].text, "汇报内容（第 1 次）");

		// Verify notifications created and unread
		const notifBefore = (await (await fetch(`${base}/api/notifications`)).json()) as {
			unreadTotal: number;
			byThread: Record<string, number>;
		};
		assert.equal(notifBefore.unreadTotal, 2);
		assert.equal(notifBefore.byThread.main, 2);

		// Mark main read
		const readRes = await fetch(`${base}/api/notifications/read`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ threadId: "main" }),
		});
		assert.equal(readRes.status, 200);
		const notifAfter = (await readRes.json()) as { unreadTotal: number };
		assert.equal(notifAfter.unreadTotal, 0);

		// 3. Manual Run Now: does not change nextRunAt, rejects concurrent 409, and passes previous report as dedup reference
		const originalNextRun = store.getJob(weeklyRes.job.id)?.nextRunAt;
		const releaseManual = () => {};
		const runningPromise = new Promise<void>((resolve) => {
			manualRunning = resolve;
		});
		holdManual = () => {
			releaseManual();
		};
		const run1 = await fetch(`${base}/api/tasks/${weeklyRes.job.id}/run`, { method: "POST" });
		assert.equal(run1.status, 202);
		await runningPromise;
		const runDup = await fetch(`${base}/api/tasks/${weeklyRes.job.id}/run`, { method: "POST" });
		assert.equal(runDup.status, 409);
		holdManual();
		await runner.drain();
		assert.equal(store.getJob(weeklyRes.job.id)?.nextRunAt, originalNextRun);
		assert.match(seenPrompts[1], /上次成功汇报/);
		assert.match(seenPrompts[1], /汇报内容（第 1 次）/);

		// 4. Failing job retries 2 times (3 total attempts) and posts scheduled_failure
		const failRes = store.createJob({
			title: "必败任务",
			mode: "agent_run",
			schedule: { kind: "once", runAt: "2026-11-26T17:05" },
			prompt: "触发失败",
		});
		assert.equal(failRes.kind, "created");
		nowMs = parseOnceRunAt("2026-11-26T17:05", "Asia/Shanghai") as number;
		await runner.tick();
		await runner.drain();
		assert.equal(failCount, 3);
		const failRuns = store.listRuns(failRes.job.id);
		assert.equal(failRuns[0].status, "failed");
		assert.equal(failRuns[0].attempts, 3);

		// 5. Missed schedule > 1 hour is skipped
		const skipRes = store.createJob({
			title: "超时跳过任务",
			mode: "direct_reminder",
			schedule: { kind: "daily", time: "18:00" },
			reminderText: "晚间提醒",
		});
		assert.equal(skipRes.kind, "created");
		nowMs = parseOnceRunAt("2026-11-26T19:30", "Asia/Shanghai") as number; // 1.5h late
		await runner.tick();
		const skipRuns = store.listRuns(skipRes.job.id);
		assert.equal(skipRuns[0].status, "skipped");

		// 6. Foreground long reply (>= 20s with no SSE listeners) creates a long_reply notification
		await fetch(`${base}/api/notifications/read`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ threadId: "main" }),
		});
		const msgRes = await fetch(`${base}/api/main/messages`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ requestId: "long-req-1", text: "帮我查一下复杂问题" }),
		});
		assert.equal(msgRes.status, 202);
		// Wait for foreground request to finish
		for (let i = 0; i < 40; i++) {
			const s = (await (await fetch(`${base}/api/main`)).json()) as {
				requests: { requestId: string; status: string }[];
			};
			if (s.requests.find((r) => r.requestId === "long-req-1")?.status === "completed") break;
			await new Promise((r) => setTimeout(r, 25));
		}
		const afterLong = (await (await fetch(`${base}/api/notifications`)).json()) as {
			unreadTotal: number;
			items: { kind: string; requestId: string | null }[];
		};
		assert.equal(afterLong.unreadTotal, 1);
		assert.equal(afterLong.items[0].kind, "long_reply");
		assert.equal(afterLong.items[0].requestId, "long-req-1");
	});
});

describe("tasks page browser E2E", { skip: !CHROMIUM && "CHROMIUM_BIN not available" }, () => {
	test("renders /tasks between Goals and Memory in sidebar, supports Run Now, shows proactive badge, and clears unread dot", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "assistant-proactive-ui-"));
		markPersonaInitialized(dir);
		t.after(() => rm(dir, { recursive: true, force: true }));

		const nowMs = parseOnceRunAt("2026-11-26T10:00", "Asia/Shanghai") as number;
		const directory = await ThreadDirectory.open({
			dataDir: dir,
			timeZone: "Asia/Shanghai",
			now: () => nowMs,
			onFatal: (error) => {
				throw error;
			},
			openSession: async (manager) => fakeSession(manager, () => "ok"),
			proactive: {
				disableAutoStart: true,
				runAgent: async () => ({ text: "本周 AI 研报：模型推理效率显著提升。", modelName: "fake" }),
			},
		});
		const server = await listenMainThread(directory, 0);
		t.after(async () => {
			server.close();
			await directory.close();
		});
		const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

		const created = directory.proactive?.createJob({
			title: "每周 AI 研报",
			mode: "agent_run",
			schedule: { kind: "weekly", weekdays: [5], time: "17:00" },
			prompt: "总结 AI 新闻与研报",
		});
		assert(created && created.kind === "created");

		const browser = await Browser.start();
		t.after(() => browser.close());
		await browser.open(`${base}/tasks`);
		await browser.waitFor('document.querySelector(".task-card") !== null', 10_000, "task card");

		// Verify sidebar ordering: 目标 -> 定时任务 -> 长期记忆
		const navOrder = await browser.evaluate<string[]>(
			'[...document.querySelectorAll(".panel-links a")].map((el) => el.getAttribute("href"))',
		);
		assert.deepEqual(navOrder.slice(0, 3), ["/goals", "/tasks", "/memory"]);

		// Verify no manual create button on /tasks
		const hasCreateBtn = await browser.evaluate<boolean>(
			'[...document.querySelectorAll(".tasks-page button")].some((el) => el.textContent && el.textContent.includes("新建"))',
		);
		assert.equal(hasCreateBtn, false);

		// Click "立即试跑一次"
		await browser.evaluate("document.querySelector('[data-action=\"run-now\"]')?.click()");
		await directory.proactiveRunner?.drain();

		// Unread dot appears on #thread-menu while still on /tasks
		await browser.waitFor('document.querySelector(".float-menu-dot") !== null', 10_000, "unread menu dot");

		// Navigate to Main Thread -> proactive badge rendered, unread dot cleared
		await browser.open(`${base}/`);
		await browser.waitFor('document.querySelector(".proactive-badge") !== null', 10_000, "proactive badge");
		const badgeText = await browser.evaluate<string>(
			'document.querySelector(".proactive-badge")?.textContent?.trim() ?? ""',
		);
		assert.equal(badgeText, "手动试跑 · 每周 AI 研报");
		await browser.waitFor('document.querySelector(".float-menu-dot") === null', 10_000, "unread dot cleared");
	});
});
