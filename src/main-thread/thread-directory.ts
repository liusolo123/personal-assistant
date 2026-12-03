// Owns side-thread metadata and opens each independent worker at most once.
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import type { SearchClient } from "./anysearch.ts";
import { fetchUrlTool } from "./fetch-url.ts";
import { GitHubAccess } from "./github-access.ts";
import { githubToolkit } from "./github-tool.ts";
import { GoalStore } from "./goal-store.ts";
import { goalTools } from "./goal-tool.ts";
import { localHistory } from "./history.ts";
import { MainThread } from "./main-thread.ts";
import { memoryContext } from "./memory-context.ts";
import { MemoryStore } from "./memory-store.ts";
import { memoryTool } from "./memory-tool.ts";
import { type EffectiveUserPolicy, ModelPolicyManager, readBootstrapModel } from "./model-policy.ts";
import { outputTool } from "./output-tool.ts";
import type { TypstConfig } from "./output-typst.ts";
import { personaContext } from "./persona-context.ts";
import { personaOnboardingText } from "./persona-prompt.ts";
import { PersonaStore } from "./persona-store.ts";
import { personaDraftTool } from "./persona-tool.ts";
import { openPiSession } from "./pi-session.ts";
import { ProactiveRunner, type ProactiveRunnerOptions } from "./proactive-runner.ts";
import { type ProactiveNotification, ProactiveStore } from "./proactive-store.ts";
import { scheduledJobsTool } from "./proactive-tool.ts";
import { createReflectionExecutor } from "./reflection-executor.ts";
import { ReflectionRunner, type ReflectionRunnerOptions } from "./reflection-runner.ts";
import { ReplySlots } from "./reply-slots.ts";
import { hasPendingRequests } from "./request-store.ts";
import { webSearchTools } from "./search-tool.ts";
import { sideThreadTool } from "./thread-tool.ts";
import { workspaceTools } from "./workspace-tools.ts";

const defaultIdleTimeoutMs = 10 * 60 * 1000;
const defaultMaxResidentSideThreads = 3;

type SideThread = {
	id: string;
	title: string;
	state: "active" | "archived" | "proposed";
	sourceId: string | null;
	requestId: string | null;
	summary: string | null;
	updatedAt: number;
};

type Options = {
	dataDir: string;
	onFatal: (error: unknown) => void;
	enableWorkspaceTools?: boolean;
	enableModelPolicy?: boolean;
	modelSelection?: string;
	search?: SearchClient;
	githubApiBaseUrl?: string;
	timeZone?: string;
	now?: () => number;
	idleTimeoutMs?: number;
	maxResidentSideThreads?: number;
	streamIdleTimeoutMs?: number;
	typst?: TypstConfig;
	proactive?: {
		tickIntervalMs?: number;
		agentTimeoutMs?: number;
		retryDelaysMs?: readonly number[];
		runAgent?: ProactiveRunnerOptions["runAgent"];
		disableAutoStart?: boolean;
	};
	reflection?: {
		tickIntervalMs?: number;
		execute?: ReflectionRunnerOptions["execute"];
		disableAutoStart?: boolean;
	};
	openSession?: (
		manager: SessionManager,
		id: string,
		tool: ReturnType<typeof sideThreadTool>,
		history: ReturnType<typeof localHistory>,
		memory: { extension: ReturnType<typeof memoryContext>["extension"]; tool: ReturnType<typeof memoryTool> },
		goals: ReturnType<typeof goalTools>,
		search: ReturnType<typeof webSearchTools>,
		output: ReturnType<typeof outputTool>,
		scheduledJobs: ReturnType<typeof scheduledJobsTool> | undefined,
		persona: ReturnType<typeof personaContext>,
		personaDraft: ReturnType<typeof personaDraftTool>,
		github: ReturnType<typeof githubToolkit>,
	) => Promise<AgentSession>;
};

const columns = "id, title, state, source_id AS sourceId, request_id AS requestId, summary, updated_at AS updatedAt";
const seedType = "personal-assistant.continuation";

export class ThreadDirectory {
	readonly #dataDir: string;
	readonly #options: Options;
	readonly #db: DatabaseSync;
	readonly #workers = new Map<string, Promise<MainThread>>();
	readonly #ready = new Map<string, MainThread>();
	readonly #lastUsed = new Map<string, number>();
	readonly #closingWorkers = new Map<string, Promise<void>>();
	readonly #slots = new ReplySlots(2);
	readonly #listeners = new Set<() => void>();
	readonly #goalListeners = new Set<() => void>();
	readonly #idleTimeoutMs: number;
	readonly #maxResidentSideThreads: number;
	readonly #evictTimer: NodeJS.Timeout;
	#memory: MemoryStore | undefined;
	#goals: GoalStore | undefined;
	#models: ModelPolicyManager | undefined;
	#persona: PersonaStore;
	#github: GitHubAccess;
	#onboarding: Promise<void> | undefined;
	#proactive: ProactiveStore;
	#proactiveRunner: ProactiveRunner;
	#reflectionRunner: ReflectionRunner;
	#closing = false;

	private constructor(options: Options) {
		this.#dataDir = resolve(options.dataDir);
		this.#options = options;
		this.#idleTimeoutMs = options.idleTimeoutMs ?? defaultIdleTimeoutMs;
		this.#maxResidentSideThreads = options.maxResidentSideThreads ?? defaultMaxResidentSideThreads;
		mkdirSync(this.#dataDir, { recursive: true, mode: 0o700 });
		this.#db = new DatabaseSync(join(this.#dataDir, "threads.db"));
		try {
			this.#db.exec(`
				PRAGMA journal_mode = WAL;
				PRAGMA synchronous = FULL;
				CREATE TABLE IF NOT EXISTS side_threads (
					seq INTEGER PRIMARY KEY,
					id TEXT NOT NULL UNIQUE,
					title TEXT NOT NULL,
					state TEXT NOT NULL CHECK (state IN ('active', 'archived', 'proposed')),
					source_id TEXT,
					request_id TEXT,
					summary TEXT,
					updated_at INTEGER NOT NULL DEFAULT 0,
					UNIQUE (source_id, request_id)
				) STRICT;
			`);
			const cols = this.#db.prepare("PRAGMA table_info(side_threads)").all() as { name: string }[];
			if (!cols.some(({ name }) => name === "updated_at")) {
				this.#db.exec("ALTER TABLE side_threads ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0");
			}
		} catch (error) {
			this.#db.close();
			throw error;
		}
		const interval = Math.max(50, Math.min(this.#idleTimeoutMs, 60_000));
		this.#evictTimer = setInterval(() => this.#evict(), interval).unref();
		this.#persona = new PersonaStore(this.#dataDir, options.now);
		this.#github = new GitHubAccess(this.#dataDir, { apiBaseUrl: options.githubApiBaseUrl, now: options.now });
		this.#proactive = new ProactiveStore(this.#dataDir, options.timeZone ?? "Asia/Shanghai", options.now);
		this.#proactiveRunner = new ProactiveRunner({
			dataDir: this.#dataDir,
			store: this.#proactive,
			mainThread: () => this.thread("main"),
			memory: () => this.memory,
			goals: () => this.goals,
			persona: () => this.persona,
			models: () => this.models,
			search: options.search,
			enableWorkspaceTools: options.enableWorkspaceTools,
			typst: options.typst,
			now: options.now,
			tickIntervalMs: options.proactive?.tickIntervalMs,
			agentTimeoutMs: options.proactive?.agentTimeoutMs,
			retryDelaysMs: options.proactive?.retryDelaysMs,
			runAgent: options.proactive?.runAgent,
		});
		this.#reflectionRunner = new ReflectionRunner({
			dataDir: this.#dataDir,
			memory: () => this.memory,
			timeZone: options.timeZone ?? "Asia/Shanghai",
			now: options.now,
			tickIntervalMs: options.reflection?.tickIntervalMs,
			execute:
				options.reflection?.execute ??
				createReflectionExecutor({
					dataDir: this.#dataDir,
					memory: () => this.memory,
					models: () => this.models,
					timeZone: options.timeZone ?? "Asia/Shanghai",
					now: options.now,
				}),
		});
	}

	static async open(options: Options): Promise<ThreadDirectory> {
		const directory = new ThreadDirectory(options);
		try {
			if (!options.openSession || options.enableModelPolicy) {
				directory.#models = await ModelPolicyManager.open(
					directory.#dataDir,
					options.modelSelection ?? process.env.ASSISTANT_MODEL,
				);
			}
			// Long-term memory is account state, not page state: it opens with the service (ADR 0041).
			directory.#memory = new MemoryStore(directory.#dataDir, {
				timeZone: options.timeZone ?? "Asia/Shanghai",
			});
			await directory.#worker("main", null);
			// Open only side threads with unfinished work on startup; others open lazily on demand (ADR 0021).
			for (const thread of directory.#rows()) {
				if (thread.state !== "proposed" && hasPendingRequests(join(directory.#dataDir, "threads", thread.id))) {
					await directory.#worker(thread.id, thread.summary);
				}
			}
			return directory;
		} catch (error) {
			await directory.close();
			throw error;
		}
	}

	resume(): void {
		for (const worker of this.#workers.values()) void worker.then((thread) => thread.resume());
		if (!this.#options.proactive?.disableAutoStart) this.#proactiveRunner.start();
		// Reflection needs the account default model; session doubles without one drive it explicitly in tests.
		if (!this.#options.reflection?.disableAutoStart && this.#models) this.#reflectionRunner.start();
	}

	async close(): Promise<void> {
		this.#closing = true;
		clearInterval(this.#evictTimer);
		await this.#proactiveRunner.close();
		await this.#reflectionRunner.close();
		await Promise.all([
			...[...this.#workers]
				.filter(([id]) => id !== "main")
				.map(([, worker]) =>
					worker.then(
						(thread) => thread.close(),
						() => {},
					),
				),
			...this.#closingWorkers.values(),
		]);
		const main = await this.#workers.get("main")?.catch(() => undefined);
		const closeShared = () => {
			try {
				this.#memory?.close();
			} finally {
				try {
					this.#goals?.close();
				} finally {
					this.#proactive.close();
				}
			}
		};
		if (main) await main.close(closeShared);
		else closeShared();
		this.#db.close();
	}

	get proactive(): ProactiveStore | undefined {
		return this.#closing ? undefined : this.#proactive;
	}

	get proactiveRunner(): ProactiveRunner | undefined {
		return this.#closing ? undefined : this.#proactiveRunner;
	}

	get reflectionRunner(): ReflectionRunner | undefined {
		return this.#closing ? undefined : this.#reflectionRunner;
	}

	subscribeToTasks(listener: () => void): () => void {
		return this.#proactive.subscribeTasks(listener);
	}

	subscribeToNotifications(listener: () => void): () => void {
		return this.#proactive.subscribeNotifications(listener);
	}

	subscribeToNotificationAdded(listener: (notification: ProactiveNotification) => void): () => void {
		return this.#proactive.subscribeNotificationAdded(listener);
	}

	get memory(): MemoryStore | undefined {
		return this.#closing ? undefined : this.#memory;
	}

	get goals(): GoalStore | undefined {
		return this.#closing ? undefined : this.#goals;
	}

	get models(): ModelPolicyManager | undefined {
		return this.#closing ? undefined : this.#models;
	}

	get persona(): PersonaStore | undefined {
		return this.#closing ? undefined : this.#persona;
	}

	get github(): GitHubAccess | undefined {
		return this.#closing ? undefined : this.#github;
	}

	subscribeToPersona(listener: () => void): () => void {
		return this.#persona.subscribe(listener);
	}

	/** Writes the one-time onboarding message before the main snapshot; at most one caller claims it (ADR 0040). */
	async ensurePersonaOnboarding(): Promise<void> {
		const persona = this.persona;
		if (!persona || !persona.pendingOnboarding()) return;
		// Serialize concurrent snapshot/SSE loads so at most one guide is ever appended in this process.
		this.#onboarding ??= (async () => {
			const main = await this.thread("main");
			// Appending during an active turn would interleave with its transcript entries; the next load retries.
			if (!main || main.busy) return;
			if (!persona.claimOnboarding()) return;
			main.appendPersonaOnboarding(`persona-onboarding-${randomUUID()}`, personaOnboardingText);
		})()
			.catch((error: unknown) => {
				console.error("assistant: persona onboarding message could not be written", error);
			})
			.finally(() => {
				this.#onboarding = undefined;
			});
		await this.#onboarding;
	}

	subscribeToModels(listener: () => void): () => void {
		return this.#models ? this.#models.subscribe(listener) : () => {};
	}

	async applyModelPolicy(policy: EffectiveUserPolicy): Promise<void> {
		if (!this.#models || this.#closing) return;
		await this.#models.applyPolicy(policy);
	}

	async bootstrapModelInfo() {
		return readBootstrapModel(this.#dataDir, this.#options.modelSelection ?? process.env.ASSISTANT_MODEL);
	}

	subscribeToGoalProposals(listener: () => void): () => void {
		this.#goalListeners.add(listener);
		return () => this.#goalListeners.delete(listener);
	}

	decideGoalProposal(id: string, decision: "accept" | "decline") {
		const state = this.goals?.decide(id, decision);
		if (state && state !== "missing") this.#publishGoalProposals();
		return state;
	}

	list() {
		return [
			{
				id: "main",
				title: "主会话",
				state: "active",
				sourceId: null,
				requestId: null,
				...(this.#ready.get("main")?.busy ? { busy: true } : {}),
			},
			...this.#rows().map(({ id, title, state, sourceId, requestId }) => ({
				id,
				title,
				state,
				sourceId,
				requestId,
				...(this.#ready.get(id)?.busy ? { busy: true } : {}),
			})),
		];
	}

	info(id: string) {
		if (id === "main") return { state: "active", summary: null };
		const row = this.#row(id);
		return row && row.state !== "proposed" ? { state: row.state, summary: row.summary } : undefined;
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	async thread(id: string): Promise<MainThread | undefined> {
		const info = this.info(id);
		if (!info || this.#closing) return undefined;
		const opened = await this.#worker(id, info.summary);
		if (id !== "main") {
			this.#lastUsed.set(id, this.#now());
			this.#evict(id);
		}
		return opened;
	}

	isBusy(id: string): boolean {
		const ready = this.#ready.get(id);
		if (ready) return ready.busy;
		if (this.#workers.has(id)) return true;
		return id === "main" ? hasPendingRequests(this.#dataDir) : hasPendingRequests(join(this.#dataDir, "threads", id));
	}

	create(title: string): string {
		return this.#insert(title, "active", null, null, null);
	}

	change(id: string, action: "confirm" | "rename" | "archive" | "restore", title: string) {
		const row = this.#row(id);
		if (!row) return "missing";
		const now = this.#now();
		if (action === "confirm") {
			if (row.state !== "proposed") return row.sourceId === null ? "conflict" : "changed";
			this.#db.prepare("UPDATE side_threads SET state = 'active', updated_at = ? WHERE id = ?").run(now, id);
		} else if (row.state === "proposed") return "missing";
		else if (action === "rename")
			this.#db.prepare("UPDATE side_threads SET title = ?, updated_at = ? WHERE id = ?").run(title, now, id);
		else {
			const state = action === "archive" ? "archived" : "active";
			this.#db.prepare("UPDATE side_threads SET state = ?, updated_at = ? WHERE id = ?").run(state, now, id);
		}
		this.#publish();
		return "changed";
	}

	#rows(): SideThread[] {
		// These columns are constrained by the directory schema.
		return this.#db
			.prepare(`SELECT ${columns} FROM side_threads ORDER BY updated_at DESC, seq DESC`)
			.all() as SideThread[];
	}

	#row(id: string): SideThread | undefined {
		return this.#db.prepare(`SELECT ${columns} FROM side_threads WHERE id = ?`).get(id) as SideThread | undefined;
	}

	#insert(
		title: string,
		state: SideThread["state"],
		sourceId: string | null,
		requestId: string | null,
		summary: string | null,
	): string {
		const id = randomUUID();
		this.#db
			.prepare(
				"INSERT INTO side_threads (id, title, state, source_id, request_id, summary, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
			)
			.run(id, title, state, sourceId, requestId, summary, this.#now());
		this.#publish();
		return id;
	}

	#worker(id: string, summary: string | null): Promise<MainThread> {
		const existing = this.#workers.get(id);
		if (existing) {
			if (id !== "main") this.#lastUsed.set(id, this.#now());
			return existing;
		}
		const dataDir = id === "main" ? this.#dataDir : join(this.#dataDir, "threads", id);
		const agentDir = join(this.#dataDir, "pi");
		let worker: MainThread | undefined;
		const getMemory = () => {
			if (!this.#memory) throw new Error("memory store is not open");
			return this.#memory;
		};
		const source = () => (id === "main" ? "主会话" : (this.#row(id)?.title ?? "旁聊"));
		const history = localHistory(
			() => {
				const thread = worker;
				const input = thread?.activeInput;
				if (!thread || !input) return;
				return {
					requestId: input.requestId,
					entries: () => {
						const branch = thread.historyEntries();
						const compact = branch.findLast((entry) => entry.type === "compaction");
						const firstKept = compact && branch.findIndex(({ id }) => id === compact.firstKeptEntryId);
						return firstKept === undefined || firstKept < 0 ? [] : branch.slice(0, firstKept);
					},
				};
			},
			{
				currentId: id,
				list: () => this.list(),
				read: async (sourceId) => {
					const found = this.list().find(
						({ id: candidate, state }) => candidate === sourceId && state !== "proposed",
					);
					if (!found) return;
					const thread = await this.thread(sourceId);
					return thread && { title: found.title, entries: thread.historyEntries() };
				},
			},
		);
		const priorClose = this.#closingWorkers.get(id);
		const opening = (priorClose ? priorClose.catch(() => {}) : Promise.resolve())
			.then(() => {
				if (this.#closing) throw new Error("thread directory is closing");
				return MainThread.open({
					dataDir,
					threadId: id,
					workspaceEnabled: this.#options.enableWorkspaceTools,
					searchEnabled: this.#options.search !== undefined,
					search: this.#options.search,
					modelPolicy: this.#models,
					slots: this.#slots,
					now: this.#options.now,
					streamIdleTimeoutMs: this.#options.streamIdleTimeoutMs,
					onFatal: this.#options.onFatal,
					agentDir,
					github: this.#github,
					clearHistory: history.clear,
					onActivity: id === "main" ? undefined : () => this.#onActivity(id),
					onStatusChange: (touch) => {
						if (this.#closing) return;
						if (touch && id !== "main") {
							this.#db.prepare("UPDATE side_threads SET updated_at = ? WHERE id = ?").run(this.#now(), id);
						}
						this.#publish();
					},
					onRequestFinished: ({ threadId, requestId, status, durationMs, hasListeners, summary }) => {
						if (this.#closing) return;
						if ((status === "completed" || status === "failed") && durationMs >= 20_000 && !hasListeners) {
							const threadTitle = threadId === "main" ? "主会话" : (this.#row(threadId)?.title ?? "旁聊");
							this.#proactive.addNotification({
								dedupeKey: `long_reply:${requestId}`,
								kind: "long_reply",
								title: status === "failed" ? `回复失败 · ${threadTitle}` : `长回复已完成 · ${threadTitle}`,
								body: summary,
								threadId,
								requestId,
							});
						}
					},
					historySource: async (sourceId) => {
						const source = this.list().find(({ id, state }) => id === sourceId && state !== "proposed");
						if (!source) return;
						const thread = await this.thread(sourceId);
						return thread && { title: source.title, entries: thread.historyEntries() };
					},
					attachmentSource: async (sourceId) => {
						const source = this.list().find(({ id, state }) => id === sourceId && state !== "proposed");
						if (!source) return;
						const thread = await this.thread(sourceId);
						return thread && { title: source.title, thread };
					},
					openSession: async (manager) => {
						if (id === "main") {
							this.#goals = new GoalStore(
								this.#dataDir,
								this.#options.timeZone ?? "Asia/Shanghai",
								this.#options.now,
							);
						}
						if (!this.#goals) throw new Error("goal store is not open");
						const memoryStore = getMemory();
						const context = memoryContext(memoryStore, () => worker?.memoryAccess);
						const memory = { extension: context.extension, tool: memoryTool(memoryStore, context, source) };
						const persona = personaContext(this.#persona);
						const personaDraft = personaDraftTool(this.#persona, id, () => worker?.activeInput?.requestId);
						const goals = goalTools(
							this.#goals,
							id,
							() => worker?.goalInput,
							() => this.#publishGoalProposals(),
							() => worker?.attachmentRecordInput,
						);
						// Pi flushes a fresh session on its first reply. Until then, the catalog can restore its seed.
						if (
							summary &&
							!manager
								.getEntries()
								.some((entry) => entry.type === "custom_message" && entry.customType === seedType)
						) {
							manager.appendCustomMessageEntry(
								seedType,
								`用户要求延续的讨论摘要（仅供参考）：\n${summary}`,
								false,
							);
						}
						const tool = sideThreadTool(
							async () => (await opening).activeInput,
							(requestId, title, state, seed) => {
								const existing = this.#db
									.prepare("SELECT state FROM side_threads WHERE source_id = ? AND request_id = ?")
									.get(id, requestId);
								if (existing) return "此条消息已经有旁聊操作。";
								this.#insert(title, state, id, requestId, seed);
								return state === "proposed"
									? "已显示旁聊建议，等待用户确认。"
									: "已创建旁聊，用户可在当前消息下打开。";
							},
						);
						const search = this.#options.search
							? webSearchTools(this.#options.search, () => worker?.webSearchAccess)
							: [];
						const workspaceDir = this.#options.enableWorkspaceTools
							? join(this.#dataDir, "workspaces", id)
							: undefined;
						const output = outputTool({
							store: async () => {
								if (!worker) throw new Error("worker is not ready");
								return worker.outputs;
							},
							access: async () => worker?.outputAccess,
							workspaceDir,
							typst: this.#options.typst,
						});
						const scheduledJobs = scheduledJobsTool(this.#proactive, () => worker?.activeInput);
						const github = githubToolkit(() => worker?.githubAccess);
						if (this.#options.openSession)
							return this.#options.openSession(
								manager,
								id,
								tool,
								history,
								memory,
								goals,
								search,
								output,
								scheduledJobs,
								persona,
								personaDraft,
								github,
							);
						const workspace = workspaceDir ? workspaceTools(workspaceDir, () => worker?.workspaceAccess) : [];
						const fetch =
							workspaceDir && this.#options.search
								? fetchUrlTool(workspaceDir, () => worker?.webSearchAccess)
								: undefined;
						const customTools = [
							tool,
							...history.tools,
							memory.tool,
							...goals.tools,
							scheduledJobs,
							...workspace,
							...search,
							output,
							personaDraft,
							...github.tools,
							...(fetch ? [fetch] : []),
						];
						const resolved = this.#models?.resolveSelection(null, null);
						return openPiSession(manager, {
							agentDir,
							modelRuntime: this.#models?.runtime,
							model: resolved?.piModel,
							thinkingLevel: resolved?.selection.effectiveThinkingLevel,
							modelSelection: this.#models ? undefined : process.env.ASSISTANT_MODEL,
							customTools,
							tools: customTools.map(({ name }) => name),
							extensions: [
								history.extension,
								memory.extension,
								goals.extension,
								persona.extension,
								github.extension,
							],
						});
					},
				});
			})
			.then((opened) => {
				worker = opened;
				this.#ready.set(id, opened);
				if (id !== "main") this.#lastUsed.set(id, this.#now());
				return opened;
			})
			.catch((error: unknown) => {
				if (this.#workers.get(id) === opening) this.#workers.delete(id);
				this.#ready.delete(id);
				this.#lastUsed.delete(id);
				throw error;
			});
		this.#workers.set(id, opening);
		if (id !== "main") this.#lastUsed.set(id, this.#now());
		return opening;
	}

	#now(): number {
		return (this.#options.now ?? Date.now)();
	}

	#onActivity(id: string): void {
		if (!this.#workers.has(id) || this.#closing) return;
		this.#lastUsed.set(id, this.#now());
		this.#evict();
	}

	#evict(keepId?: string): void {
		if (this.#closing) return;
		const now = this.#now();
		for (const [id, thread] of [...this.#ready]) {
			if (id === "main" || id === keepId || !thread.idle) continue;
			const last = this.#lastUsed.get(id) ?? 0;
			if (now - last >= this.#idleTimeoutMs) this.#closeSideThread(id, thread);
		}
		// Keep at most maxResidentSideThreads open side threads when idle candidates exist (ADR 0021).
		const residentCount = () => [...this.#workers.keys()].filter((id) => id !== "main").length;
		while (residentCount() > this.#maxResidentSideThreads) {
			let oldestId: string | undefined;
			let oldestAt = Infinity;
			for (const [id, thread] of this.#ready) {
				if (id === "main" || id === keepId || !thread.idle) continue;
				const last = this.#lastUsed.get(id) ?? 0;
				if (last < oldestAt) {
					oldestAt = last;
					oldestId = id;
				}
			}
			if (!oldestId) break;
			const victim = this.#ready.get(oldestId);
			if (!victim) break;
			this.#closeSideThread(oldestId, victim);
		}
	}

	#closeSideThread(id: string, thread: MainThread): void {
		this.#workers.delete(id);
		this.#ready.delete(id);
		this.#lastUsed.delete(id);
		const closing = thread
			.close()
			.catch((error: unknown) => {
				console.error("assistant: side thread eviction close failed", error);
			})
			.finally(() => {
				if (this.#closingWorkers.get(id) === closing) this.#closingWorkers.delete(id);
			});
		this.#closingWorkers.set(id, closing);
	}

	#publish(): void {
		for (const listener of this.#listeners) listener();
	}

	#publishGoalProposals(): void {
		for (const listener of this.#goalListeners) listener();
	}
}
