// Schedules and executes per-account proactive jobs on a dedicated 1-slot background lane.
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { SearchClient } from "./anysearch.ts";
import { fetchUrlTool } from "./fetch-url.ts";
import { GoalCalendar } from "./goal-calendar.ts";
import type { GoalStore } from "./goal-store.ts";
import { goalTools } from "./goal-tool.ts";
import type { MainThread } from "./main-thread.ts";
import type { MemoryStore } from "./memory-store.ts";
import type { ModelPolicyManager } from "./model-policy.ts";
import { outputTool } from "./output-tool.ts";
import type { TypstConfig } from "./output-typst.ts";
import { personaInstruction } from "./persona-prompt.ts";
import type { PersonaStore } from "./persona-store.ts";
import { openPiSession } from "./pi-session.ts";
import { formatLocalDateTime, missedGraceWindowMs } from "./proactive-schedule.ts";
import type { ProactiveStore, RunTrigger, ScheduledJob } from "./proactive-store.ts";
import { ReplySlots } from "./reply-slots.ts";
import { classifyFailure } from "./request-error.ts";
import { researchSearchBudget, searchAccess, webSearchTools } from "./search-tool.ts";
import { messageText } from "./transcript.ts";
import { type WorkspaceAccess, workspaceTools } from "./workspace-tools.ts";

const defaultTickIntervalMs = 15_000;
const defaultAgentTimeoutMs = 5 * 60 * 1000;
const defaultRetryDelaysMs = [2 * 60 * 1000, 10 * 60 * 1000];
const catchUpThresholdMs = 60_000;

export type BackgroundAgentContext = {
	job: ScheduledJob;
	runId: string;
	requestId: string;
	trigger: RunTrigger;
	prompt: string;
	signal: AbortSignal;
	mainThread: MainThread;
};

export type BackgroundAgentResult = {
	text: string;
	modelName?: string | null;
};

export type ProactiveRunnerOptions = {
	dataDir: string;
	store: ProactiveStore;
	mainThread: () => Promise<MainThread | undefined>;
	memory: () => MemoryStore | undefined;
	goals: () => GoalStore | undefined;
	persona: () => PersonaStore | undefined;
	models: () => ModelPolicyManager | undefined;
	search?: SearchClient;
	enableWorkspaceTools?: boolean;
	typst?: TypstConfig;
	now?: () => number;
	tickIntervalMs?: number;
	agentTimeoutMs?: number;
	retryDelaysMs?: readonly number[];
	runAgent?: (context: BackgroundAgentContext) => Promise<BackgroundAgentResult>;
};

export class ProactiveRunner {
	readonly #options: ProactiveRunnerOptions;
	readonly #slots = new ReplySlots(1);
	readonly #runningJobs = new Set<string>();
	readonly #inFlight = new Set<Promise<void>>();
	readonly #aborts = new Set<AbortController>();
	#timer: NodeJS.Timeout | undefined;
	#closing = false;

	constructor(options: ProactiveRunnerOptions) {
		this.#options = options;
	}

	start(): void {
		if (this.#closing || this.#timer) return;
		const interval = this.#options.tickIntervalMs ?? defaultTickIntervalMs;
		this.#timer = setInterval(() => {
			void this.tick();
		}, interval).unref();
		void this.tick();
	}

	async close(): Promise<void> {
		this.#closing = true;
		if (this.#timer) {
			clearInterval(this.#timer);
			this.#timer = undefined;
		}
		for (const abort of this.#aborts) abort.abort();
		await Promise.allSettled([...this.#inFlight]);
	}

	isRunning(jobId: string): boolean {
		return this.#runningJobs.has(jobId);
	}

	async tick(): Promise<void> {
		if (this.#closing) return;
		const now = this.#now();
		const due = this.#options.store.dueJobs(now);
		for (const job of due) {
			if (this.#closing) return;
			const scheduledFor = job.nextRunAt;
			if (scheduledFor === null) continue;
			if (now - scheduledFor > missedGraceWindowMs) {
				this.#options.store.recordSkippedRun(job, scheduledFor, "服务停机超过 1 小时宽限窗口，跳过本次执行");
				this.#options.store.advanceScheduleAfterTrigger(job, now);
				continue;
			}
			const trigger: RunTrigger = now - scheduledFor > catchUpThresholdMs ? "catch_up" : "scheduled";
			this.#options.store.advanceScheduleAfterTrigger(job, Math.max(now, scheduledFor));
			this.#launch(job, trigger, scheduledFor);
		}
	}

	runNow(jobId: string): { kind: "started"; runId: string } | { kind: "missing" | "running" } {
		const job = this.#options.store.getJob(jobId);
		if (!job) return { kind: "missing" };
		if (this.#runningJobs.has(jobId)) return { kind: "running" };
		const runId = this.#launch(job, "manual", null);
		return { kind: "started", runId };
	}

	async drain(): Promise<void> {
		while (this.#inFlight.size > 0) {
			await Promise.allSettled([...this.#inFlight]);
		}
	}

	#now(): number {
		return (this.#options.now ?? Date.now)();
	}

	#launch(job: ScheduledJob, trigger: RunTrigger, scheduledFor: number | null): string {
		// Snapshot the job at trigger time so mid-run edits do not corrupt the in-flight execution.
		const snapshot: ScheduledJob = { ...job, schedule: { ...job.schedule } };
		const run = this.#options.store.startRun(snapshot.id, trigger, scheduledFor);
		this.#runningJobs.add(snapshot.id);
		const task = this.#slots
			.run(() => this.#execute(snapshot, run.id, trigger))
			.catch((error: unknown) => {
				console.error("assistant: proactive job execution error", { jobId: snapshot.id, runId: run.id }, error);
			})
			.finally(() => {
				this.#runningJobs.delete(snapshot.id);
				this.#inFlight.delete(task);
			});
		this.#inFlight.add(task);
		return run.id;
	}

	async #execute(job: ScheduledJob, runId: string, trigger: RunTrigger): Promise<void> {
		if (this.#closing) return;
		const mainThread = await this.#options.mainThread();
		if (!mainThread || this.#closing) return;
		const requestId = `job-${runId}`;
		const startedAt = this.#now();

		if (job.mode === "direct_reminder") {
			const text = job.reminderText?.trim() || job.title;
			mainThread.appendProactiveMessage(
				requestId,
				text,
				{
					kind: trigger === "manual" ? "manual_test_run" : "direct_reminder",
					jobId: job.id,
					jobTitle: job.title,
					runId,
				},
				{ durationMs: 0 },
			);
			this.#options.store.finishRun(runId, job.id, {
				status: "succeeded",
				attempts: 1,
				durationMs: 0,
				messageRequestId: requestId,
			});
			this.#options.store.addNotification({
				dedupeKey: `job_run:${runId}`,
				kind: "direct_reminder",
				title: `定时提醒 · ${job.title}`,
				body: text.slice(0, 140),
				threadId: "main",
				requestId,
				jobId: job.id,
			});
			return;
		}

		const retryDelays = this.#options.retryDelaysMs ?? defaultRetryDelaysMs;
		const maxAttempts = retryDelays.length + 1;
		let lastError: unknown;
		let attempts = 0;

		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			if (this.#closing) return;
			attempts = attempt;
			const attemptAbort = new AbortController();
			this.#aborts.add(attemptAbort);
			const timeoutMs = this.#options.agentTimeoutMs ?? defaultAgentTimeoutMs;
			const timer = setTimeout(() => attemptAbort.abort(new Error("timed out")), timeoutMs).unref();
			try {
				const prompt = buildBackgroundPrompt(job, this.#now(), this.#options.store.timeZone);
				const result = this.#options.runAgent
					? await this.#options.runAgent({
							job,
							runId,
							requestId,
							trigger,
							prompt,
							signal: attemptAbort.signal,
							mainThread,
						})
					: await this.#runPiAgent(job, requestId, prompt, attemptAbort.signal, mainThread);
				const reportText = result.text.trim();
				if (!reportText) throw new Error("background agent returned empty report");
				const durationMs = Math.max(0, Math.round(this.#now() - startedAt));
				mainThread.appendProactiveMessage(
					requestId,
					reportText,
					{
						kind: trigger === "manual" ? "manual_test_run" : "scheduled_report",
						jobId: job.id,
						jobTitle: job.title,
						runId,
					},
					{ durationMs, modelName: result.modelName ?? null },
				);
				this.#options.store.finishRun(runId, job.id, {
					status: "succeeded",
					attempts,
					durationMs,
					messageRequestId: requestId,
					reportText,
				});
				this.#options.store.addNotification({
					dedupeKey: `job_run:${runId}`,
					kind: "scheduled_report",
					title: `${trigger === "manual" ? "手动试跑" : "定时任务"} · ${job.title}`,
					body: reportText.replace(/\s+/g, " ").trim().slice(0, 140),
					threadId: "main",
					requestId,
					jobId: job.id,
				});
				return;
			} catch (error) {
				lastError = error;
				if (attempt < maxAttempts && !this.#closing) {
					const delay = retryDelays[attempt - 1] ?? 0;
					if (delay > 0) await sleepAbortable(delay, () => this.#closing);
				}
			} finally {
				clearTimeout(timer);
				this.#aborts.delete(attemptAbort);
			}
		}

		if (this.#closing) return;
		const failure = classifyFailure(lastError);
		const durationMs = Math.max(0, Math.round(this.#now() - startedAt));
		const summary = `定时任务「${job.title}」执行失败（共尝试 ${attempts} 次）：${failure.summary}`;
		mainThread.appendProactiveMessage(
			requestId,
			summary,
			{
				kind: "scheduled_failure",
				jobId: job.id,
				jobTitle: job.title,
				runId,
			},
			{ durationMs },
		);
		this.#options.store.finishRun(runId, job.id, {
			status: "failed",
			attempts,
			durationMs,
			errorSummary: failure.summary,
			messageRequestId: requestId,
		});
		this.#options.store.addNotification({
			dedupeKey: `job_run:${runId}`,
			kind: "scheduled_failure",
			title: `任务失败 · ${job.title}`,
			body: failure.summary,
			threadId: "main",
			requestId,
			jobId: job.id,
		});
	}

	async #runPiAgent(
		job: ScheduledJob,
		requestId: string,
		prompt: string,
		signal: AbortSignal,
		mainThread: MainThread,
	): Promise<BackgroundAgentResult> {
		const models = this.#options.models();
		const resolved = models?.resolveSelection(null, null);
		if (models && (!resolved?.model || !resolved.piModel)) {
			throw new Error("no default model configured for background job");
		}
		const releaseProvider = resolved?.model ? models?.acquireProvider(resolved.model.providerId) : undefined;
		const searchState = this.#options.search
			? searchAccess(job.prompt ?? job.title, () => !signal.aborted, signal, researchSearchBudget)
			: undefined;
		const searchTools = this.#options.search ? webSearchTools(this.#options.search, () => searchState) : [];
		const workspaceDir = this.#options.enableWorkspaceTools
			? join(this.#options.dataDir, "workspaces", "proactive", job.id)
			: undefined;
		const workspaceAccess: WorkspaceAccess = { mounts: [], results: new Map() };
		const workspace = workspaceDir ? workspaceTools(workspaceDir, () => workspaceAccess) : [];
		const fetchTool =
			workspaceDir && this.#options.search ? fetchUrlTool(workspaceDir, () => searchState) : undefined;
		const output = outputTool({
			store: async () => mainThread.outputs,
			access: async () => ({ requestId, signal, onCreated: () => {} }),
			workspaceDir,
			typst: this.#options.typst,
		});
		const goalsStore = this.#options.goals();
		// Expose only the read-only query_goals tool in unattended background runs (ADR 0032).
		const readOnlyGoalTools = goalsStore
			? goalTools(
					goalsStore,
					"main",
					() => undefined,
					() => {},
				).tools.filter((tool) => tool.name === "query_goals")
			: [];
		const memoryMarkdown = this.#options.memory()?.snapshot().markdown.trim();
		const persona = this.#options.persona();
		const personaText = persona ? personaInstruction(persona.snapshot()) : "";
		const customTools = [
			...readOnlyGoalTools,
			...workspace,
			...searchTools,
			output,
			...(fetchTool ? [fetchTool] : []),
		];
		const instructions = [
			"你正在独立后台上下文中执行一项定时任务，完成后结果会直接发送到用户的主会话。",
			"规则：直接输出清晰、结构化的最终汇报给用户；不要写寒暄或要求用户先回复确认；不要编造未查证的来源或链接。",
			"权限边界：你可以只读参考长期记忆与目标，但不能修改长期记忆、不能修改目标、不能创建或修改其他定时任务。",
			...(personaText ? [personaText] : []),
			...(memoryMarkdown ? [`用户长期记忆（只读参考）：\n${memoryMarkdown}`] : []),
		].join("\n\n");

		const session = await openPiSession(SessionManager.inMemory(this.#options.dataDir), {
			agentDir: join(this.#options.dataDir, "pi"),
			modelRuntime: models?.runtime,
			model: resolved?.piModel,
			thinkingLevel: resolved?.selection.effectiveThinkingLevel,
			modelSelection: models ? undefined : process.env.ASSISTANT_MODEL,
			customTools,
			tools: customTools.map(({ name }) => name),
			instructions,
		});
		session.setAutoCompactionEnabled(false);
		session.setAutoRetryEnabled(false);
		if (searchState) {
			const original = session.agent.transformContext;
			session.agent.transformContext = async (messages, turnSignal) => {
				const context = original ? await original(messages, turnSignal) : messages;
				if (!searchState.pageEvidence.size || signal.aborted || turnSignal?.aborted) return context;
				return context.map((message) => {
					if (message.role !== "toolResult" || message.toolName !== "read_web_page") return message;
					const text = searchState.pageEvidence.get(message.toolCallId);
					return text ? { ...message, content: [{ type: "text", text }] } : message;
				});
			};
		}
		const onAbort = () => {
			void session.abort().catch(() => {});
		};
		signal.addEventListener("abort", onAbort, { once: true });
		let finalText = "";
		let finalError: string | undefined;
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "message_end" && event.message.role === "assistant") {
				if (event.message.stopReason === "stop") {
					finalText = messageText(event.message.content);
				} else if (event.message.errorMessage) {
					finalError = event.message.errorMessage;
				}
			}
		});
		try {
			await session.prompt(prompt, { expandPromptTemplates: false });
			if (signal.aborted) throw new Error("background task timed out");
			if (!finalText.trim() && finalError) throw new Error(finalError);
			return {
				text: finalText,
				modelName: resolved?.model?.displayName ?? session.model?.name ?? null,
			};
		} finally {
			signal.removeEventListener("abort", onAbort);
			unsubscribe();
			session.dispose();
			releaseProvider?.();
		}
	}
}

function buildBackgroundPrompt(job: ScheduledJob, nowMs: number, timeZone: string): string {
	const weekday = new GoalCalendar(timeZone).weekday(nowMs);
	const parts = [
		`当前真实时间（${timeZone}）：${formatLocalDateTime(nowMs, timeZone)}（${weekday}）`,
		`定时任务名称：${job.title}`,
		`任务要求：\n${job.prompt ?? job.title}`,
	];
	if (job.schedule.kind !== "once" && job.lastReportText?.trim()) {
		parts.push(
			`上次成功汇报（仅供参考，避免重复总结已汇报过的旧内容）：\n${job.lastReportText.trim().slice(0, 6000)}`,
		);
	}
	return parts.join("\n\n");
}

function sleepAbortable(ms: number, isClosing: () => boolean): Promise<void> {
	return new Promise((resolve) => {
		if (isClosing()) return resolve();
		const timer = setTimeout(resolve, ms).unref();
		const poll = setInterval(() => {
			if (isClosing()) {
				clearTimeout(timer);
				clearInterval(poll);
				resolve();
			}
		}, 100).unref();
		setTimeout(() => clearInterval(poll), ms + 20).unref();
	});
}
