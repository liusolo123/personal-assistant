// Reads and writes the gateway state in SQLite; every read that leaves the store is a plain snapshot value.
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Clock } from "../clock.ts";
import type {
	Approval,
	ApprovalStatus,
	Attachment,
	Goal,
	GoalStatus,
	Message,
	MessageKind,
	MessageRole,
	State,
	Task,
	TaskStatus,
	TaskStep,
	TaskStepState,
	Thread,
	ThreadKind,
} from "./types.ts";

type ThreadRow = {
	id: string;
	kind: string;
	title: string;
	subtitle: string;
	position: number;
	created_at: number;
};

type MessageRow = {
	seq: number;
	id: string;
	thread_id: string;
	role: string;
	kind: string;
	text: string;
	created_at: number;
};

type GoalRow = {
	id: string;
	thread_id: string;
	title: string;
	week_label: string;
	status: string;
	progress: number;
	delta_label: string;
	next_check: string;
	plan: string;
};

type AttachmentRow = {
	id: string;
	message_id: string;
	filename: string;
	mime: string;
	size: number;
	path: string;
	created_at: number;
};

type TaskRow = {
	id: string;
	thread_id: string;
	title: string;
	status: string;
	worker_label: string;
	created_at: number;
};

type TaskStepRow = {
	id: string;
	task_id: string;
	position: number;
	title: string;
	state: string;
};

type ApprovalRow = {
	id: string;
	task_id: string;
	thread_id: string;
	title: string;
	scope: string;
	status: string;
	created_at: number;
	resolved_at: number | null;
};

export type NewGoal = {
	threadId: string;
	title: string;
	weekLabel: string;
	progress: number;
	deltaLabel: string;
	nextCheck: string;
	plan: string;
};

export type NewAttachment = {
	id: string;
	messageId: string;
	filename: string;
	mime: string;
	size: number;
	/** File name inside the data directory's `uploads/` folder. */
	path: string;
};

export type NewTaskStep = {
	title: string;
	state: TaskStepState;
};

export type NewTask = {
	threadId: string;
	title: string;
	workerLabel: string;
	steps: NewTaskStep[];
};

export type NewApproval = {
	taskId: string;
	threadId: string;
	title: string;
	scope: string;
};

export type ApprovalResolution =
	| { kind: "missing" }
	| { kind: "already_resolved"; approval: Approval }
	| { kind: "resolved"; approval: Approval; task: Task | undefined };

export type NewThread = {
	kind: ThreadKind;
	title: string;
	subtitle?: string;
};

export type NewMessage = {
	/** Use a known id when the event stream already announced this message before it was persisted. */
	id?: string;
	threadId: string;
	role: MessageRole;
	kind: MessageKind;
	text: string;
};

const THREAD_COLUMNS = "id, kind, title, subtitle, position, created_at";
const MESSAGE_COLUMNS = "seq, id, thread_id, role, kind, text, created_at";
const GOAL_COLUMNS = "id, thread_id, title, week_label, status, progress, delta_label, next_check, plan";
const ATTACHMENT_COLUMNS = "id, message_id, filename, mime, size, path, created_at";
const TASK_COLUMNS = "id, thread_id, title, status, worker_label, created_at";
const TASK_STEP_COLUMNS = "id, task_id, position, title, state";
const APPROVAL_COLUMNS = "id, task_id, thread_id, title, scope, status, created_at, resolved_at";

export class Store {
	#database: DatabaseSync;
	#clock: Clock;
	#savepoints = 0;

	constructor(database: DatabaseSync, clock: Clock) {
		this.#database = database;
		this.#clock = clock;
	}

	/** All threads in sidebar order. */
	listThreads(): Thread[] {
		const rows = this.#database.prepare(`SELECT ${THREAD_COLUMNS} FROM threads ORDER BY position, created_at`).all();
		return (rows as ThreadRow[]).map(toThread);
	}

	/** One thread by id, or `undefined` when it does not exist. */
	thread(id: string): Thread | undefined {
		const row = this.#database.prepare(`SELECT ${THREAD_COLUMNS} FROM threads WHERE id = ?`).get(id);
		return row === undefined ? undefined : toThread(row as ThreadRow);
	}

	mainThread(): Thread | undefined {
		const row = this.#database.prepare(`SELECT ${THREAD_COLUMNS} FROM threads WHERE kind = 'main' LIMIT 1`).get();
		return row === undefined ? undefined : toThread(row as ThreadRow);
	}

	/** One side thread by title, in sidebar order. */
	sideThread(title: string): Thread | undefined {
		const row = this.#database
			.prepare(`SELECT ${THREAD_COLUMNS} FROM threads WHERE kind = 'side' AND title = ? ORDER BY position LIMIT 1`)
			.get(title);
		return row === undefined ? undefined : toThread(row as ThreadRow);
	}

	/** Messages of one thread in send order. */
	messagesOf(threadId: string): Message[] {
		const rows = this.#database
			.prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE thread_id = ? ORDER BY seq`)
			.all(threadId);
		return (rows as MessageRow[]).map(toMessage);
	}

	/** All messages in send order, across threads. */
	listMessages(): Message[] {
		const rows = this.#database.prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages ORDER BY seq`).all();
		return (rows as MessageRow[]).map(toMessage);
	}

	/** All goals, in creation order. */
	listGoals(): Goal[] {
		const rows = this.#database.prepare(`SELECT ${GOAL_COLUMNS} FROM goals ORDER BY rowid`).all();
		return (rows as GoalRow[]).map(toGoal);
	}

	/** The goal owned by one thread, if any. */
	goalForThread(threadId: string): Goal | undefined {
		const row = this.#database.prepare(`SELECT ${GOAL_COLUMNS} FROM goals WHERE thread_id = ? LIMIT 1`).get(threadId);
		return row === undefined ? undefined : toGoal(row as GoalRow);
	}

	/** Creates a goal for a thread. A thread has at most one goal in M0. */
	createGoal(input: NewGoal): Goal {
		const goal: Goal = {
			id: randomUUID(),
			threadId: input.threadId,
			title: input.title,
			weekLabel: input.weekLabel,
			status: "active",
			progress: clampProgress(input.progress),
			deltaLabel: input.deltaLabel,
			nextCheck: input.nextCheck,
			plan: input.plan,
		};
		this.#database
			.prepare(
				"INSERT INTO goals (id, thread_id, title, week_label, status, progress, delta_label, next_check, plan) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				goal.id,
				goal.threadId,
				goal.title,
				goal.weekLabel,
				goal.status,
				goal.progress,
				goal.deltaLabel,
				goal.nextCheck,
				goal.plan,
			);
		return goal;
	}

	/** Advances a goal's weekly progress, clamped to 0–100, and returns the stored goal. */
	advanceGoal(id: string, step: number): Goal | undefined {
		const row = this.#database.prepare(`SELECT ${GOAL_COLUMNS} FROM goals WHERE id = ?`).get(id);
		if (row === undefined) return undefined;
		const goal = toGoal(row as GoalRow);
		const progress = clampProgress(goal.progress + step);
		this.#database.prepare("UPDATE goals SET progress = ? WHERE id = ?").run(progress, id);
		return { ...goal, progress };
	}

	/** All attachments, in upload order. */
	listAttachments(): Attachment[] {
		const rows = this.#database.prepare(`SELECT ${ATTACHMENT_COLUMNS} FROM attachments ORDER BY rowid`).all();
		return (rows as AttachmentRow[]).map(toAttachment);
	}

	/** One attachment plus its stored file name, for serving the bytes. */
	attachment(id: string): { attachment: Attachment; path: string } | undefined {
		const row = this.#database.prepare(`SELECT ${ATTACHMENT_COLUMNS} FROM attachments WHERE id = ?`).get(id);
		if (row === undefined) return undefined;
		const stored = row as AttachmentRow;
		return { attachment: toAttachment(stored), path: stored.path };
	}

	/** Records an uploaded file that already belongs to a message. */
	createAttachment(input: NewAttachment): Attachment {
		const createdAt = this.#clock.now();
		this.#database
			.prepare(
				"INSERT INTO attachments (id, message_id, filename, mime, size, path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
			)
			.run(input.id, input.messageId, input.filename, input.mime, input.size, input.path, createdAt);
		return {
			id: input.id,
			messageId: input.messageId,
			filename: input.filename,
			mime: input.mime,
			size: input.size,
			createdAt,
		};
	}

	/** All tasks with their steps, in creation order. */
	listTasks(): Task[] {
		const tasks = this.#database.prepare(`SELECT ${TASK_COLUMNS} FROM tasks ORDER BY rowid`).all() as TaskRow[];
		const steps = this.#database
			.prepare(`SELECT ${TASK_STEP_COLUMNS} FROM task_steps ORDER BY task_id, position`)
			.all() as TaskStepRow[];
		const stepsByTask = new Map<string, TaskStep[]>();
		for (const step of steps) {
			const list = stepsByTask.get(step.task_id) ?? [];
			list.push(toTaskStep(step));
			stepsByTask.set(step.task_id, list);
		}
		return tasks.map((task) => toTask(task, stepsByTask.get(task.id) ?? []));
	}

	/** One task with its steps. */
	task(id: string): Task | undefined {
		const row = this.#database.prepare(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = ?`).get(id);
		if (row === undefined) return undefined;
		const steps = this.#database
			.prepare(`SELECT ${TASK_STEP_COLUMNS} FROM task_steps WHERE task_id = ? ORDER BY position`)
			.all(id) as TaskStepRow[];
		return toTask(row as TaskRow, steps.map(toTaskStep));
	}

	/** The first task owned by a thread, if any. */
	taskForThread(threadId: string): Task | undefined {
		const row = this.#database
			.prepare(`SELECT ${TASK_COLUMNS} FROM tasks WHERE thread_id = ? ORDER BY rowid LIMIT 1`)
			.get(threadId);
		return row === undefined ? undefined : this.task((row as TaskRow).id);
	}

	/** Creates a task and its steps in one savepoint. */
	createTask(input: NewTask): Task {
		const id = randomUUID();
		const createdAt = this.#clock.now();
		this.#atomic(() => {
			this.#database
				.prepare(
					"INSERT INTO tasks (id, thread_id, title, status, worker_label, created_at) VALUES (?, ?, ?, ?, ?, ?)",
				)
				.run(id, input.threadId, input.title, "running", input.workerLabel, createdAt);
			input.steps.forEach((step, position) => {
				this.#database
					.prepare("INSERT INTO task_steps (id, task_id, position, title, state) VALUES (?, ?, ?, ?, ?)")
					.run(randomUUID(), id, position, step.title, step.state);
			});
		});
		const task = this.task(id);
		if (task === undefined) throw new Error("the task was not stored");
		return task;
	}

	/**
	 * Advances one progress step: the running step becomes done and the next step becomes running, except the last
	 * step, which stays pending until the approval resolves. Returns undefined when no step is running.
	 */
	advanceTask(id: string): Task | undefined {
		const task = this.task(id);
		if (task === undefined) return undefined;
		const running = task.steps.find((step) => step.state === "running");
		if (running === undefined) return undefined;
		this.#atomic(() => {
			this.#database.prepare("UPDATE task_steps SET state = 'done' WHERE id = ?").run(running.id);
			const next = task.steps.find((step) => step.position === running.position + 1);
			if (next !== undefined && next.position < task.steps.length - 1) {
				this.#database.prepare("UPDATE task_steps SET state = 'running' WHERE id = ?").run(next.id);
			}
		});
		return this.task(id);
	}

	/** All approvals, in creation order. */
	listApprovals(): Approval[] {
		const rows = this.#database.prepare(`SELECT ${APPROVAL_COLUMNS} FROM approvals ORDER BY rowid`).all();
		return (rows as ApprovalRow[]).map(toApproval);
	}

	/** One approval by id. */
	approval(id: string): Approval | undefined {
		const row = this.#database.prepare(`SELECT ${APPROVAL_COLUMNS} FROM approvals WHERE id = ?`).get(id);
		return row === undefined ? undefined : toApproval(row as ApprovalRow);
	}

	/** The open approval of a task, if one was already requested. */
	pendingApprovalForTask(taskId: string): Approval | undefined {
		const row = this.#database
			.prepare(`SELECT ${APPROVAL_COLUMNS} FROM approvals WHERE task_id = ? AND status = 'pending' LIMIT 1`)
			.get(taskId);
		return row === undefined ? undefined : toApproval(row as ApprovalRow);
	}

	/** Records a pending approval request. */
	createApproval(input: NewApproval): Approval {
		const approval: Approval = {
			id: randomUUID(),
			taskId: input.taskId,
			threadId: input.threadId,
			title: input.title,
			scope: input.scope,
			status: "pending",
			createdAt: this.#clock.now(),
			resolvedAt: null,
		};
		this.#database
			.prepare(
				"INSERT INTO approvals (id, task_id, thread_id, title, scope, status, created_at, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				approval.id,
				approval.taskId,
				approval.threadId,
				approval.title,
				approval.scope,
				approval.status,
				approval.createdAt,
				approval.resolvedAt,
			);
		return approval;
	}

	/** Moves a task to another status, for the approval request and its resolution. */
	setTaskStatus(id: string, status: TaskStatus): Task | undefined {
		this.#database.prepare("UPDATE tasks SET status = ? WHERE id = ?").run(status, id);
		return this.task(id);
	}

	/**
	 * Confirms or declines an approval once. Confirming completes the task and marks its last step done; declining
	 * cancels the task without executing the action. A second decision is reported, not applied again.
	 */
	resolveApproval(id: string, decision: "confirm" | "decline"): ApprovalResolution {
		const approval = this.approval(id);
		if (approval === undefined) return { kind: "missing" };
		if (approval.status !== "pending") return { kind: "already_resolved", approval };
		const status: ApprovalStatus = decision === "confirm" ? "confirmed" : "declined";
		this.#atomic(() => {
			this.#database
				.prepare("UPDATE approvals SET status = ?, resolved_at = ? WHERE id = ?")
				.run(status, this.#clock.now(), id);
			this.#database
				.prepare("UPDATE tasks SET status = ? WHERE id = ?")
				.run(decision === "confirm" ? "completed" : "cancelled", approval.taskId);
			if (decision === "confirm") {
				const last = this.task(approval.taskId)?.steps.at(-1);
				if (last !== undefined) {
					this.#database.prepare("UPDATE task_steps SET state = 'done' WHERE id = ?").run(last.id);
				}
			}
		});
		const resolved = this.approval(id);
		if (resolved === undefined) return { kind: "missing" };
		return { kind: "resolved", approval: resolved, task: this.task(approval.taskId) };
	}

	/** The full render state: threads, messages, goals, attachments and tasks. */
	snapshot(): State {
		return {
			threads: this.listThreads(),
			messages: this.listMessages(),
			goals: this.listGoals(),
			attachments: this.listAttachments(),
			tasks: this.listTasks(),
			approvals: this.listApprovals(),
		};
	}

	/** Creates a thread at the end of the sidebar. */
	createThread(input: NewThread): Thread {
		const row = this.#database.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS next FROM threads").get() as {
			next: number;
		};
		const thread: Thread = {
			id: randomUUID(),
			kind: input.kind,
			title: input.title,
			subtitle: input.subtitle ?? "",
			position: row.next,
			createdAt: this.#clock.now(),
		};
		this.#database
			.prepare("INSERT INTO threads (id, kind, title, subtitle, position, created_at) VALUES (?, ?, ?, ?, ?, ?)")
			.run(thread.id, thread.kind, thread.title, thread.subtitle, thread.position, thread.createdAt);
		return thread;
	}

	/** Appends a message and returns it with its assigned sequence number. */
	appendMessage(input: NewMessage): Message {
		const id = input.id ?? randomUUID();
		const createdAt = this.#clock.now();
		this.#database
			.prepare("INSERT INTO messages (id, thread_id, role, kind, text, created_at) VALUES (?, ?, ?, ?, ?, ?)")
			.run(id, input.threadId, input.role, input.kind, input.text, createdAt);
		const row = this.#database.prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE id = ?`).get(id);
		return toMessage(row as MessageRow);
	}

	/** Creates the main thread and the sport side thread with the approved seed conversation. */
	seed(): void {
		if (this.listThreads().length > 0) return;
		const main = this.createThread({ kind: "main", title: "主要聊天", subtitle: "脚本化助理 · 本地" });
		this.appendMessage({
			threadId: main.id,
			role: "assistant",
			kind: "text",
			text: "早上好。今天有一件固定的事：运动目标的周三训练；另一个任务在等你确认。",
		});

		const sport = this.createThread({ kind: "side", title: "运动", subtitle: "周三 · 腿部 + 核心" });
		this.appendMessage({ threadId: sport.id, role: "user", kind: "text", text: "周三的记录，帮我看看完成度" });
		this.appendMessage({
			threadId: sport.id,
			role: "assistant",
			kind: "text",
			text: "看完了：4 组完成 3 组，深蹲 +5kg。完成度 75%，比上周高 12%。下周把核心加到 2 次。",
		});
		this.createGoal({
			threadId: sport.id,
			title: "运动",
			weekLabel: "第 6 周",
			progress: 68,
			deltaLabel: "比上周 +12%",
			nextCheck: "周三 20:00 · 腿部 + 核心",
			plan: "本周 3 次：腿部 + 核心，周日恢复跑。",
		});

		this.createTask({
			threadId: main.id,
			title: "构建失败排查",
			workerLabel: "脚本化任务 · 本机",
			steps: [
				{ title: "复现构建失败", state: "done" },
				{ title: "定位 lockfile 不同步", state: "done" },
				{ title: "重新生成并验证", state: "running" },
				{ title: "等待确认后推送", state: "pending" },
			],
		});
	}

	/** Deletes every thread and message, then writes the seed again, in one transaction. */
	reset(): void {
		this.#database.exec("BEGIN");
		try {
			this.#database.exec("DELETE FROM messages; DELETE FROM threads;");
			this.seed();
			this.#database.exec("COMMIT");
		} catch (error) {
			this.#database.exec("ROLLBACK");
			throw error;
		}
	}

	/** Runs `operation` under a savepoint so it composes with the reset transaction. */
	#atomic<T>(operation: () => T): T {
		const name = `sp_${++this.#savepoints}`;
		this.#database.exec(`SAVEPOINT ${name}`);
		try {
			const value = operation();
			this.#database.exec(`RELEASE ${name}`);
			return value;
		} catch (error) {
			this.#database.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
			throw error;
		}
	}
}

// SQLite rows are a schema boundary: the columns above are the only shape this store selects.
function toThread(row: ThreadRow): Thread {
	return {
		id: row.id,
		kind: row.kind as ThreadKind,
		title: row.title,
		subtitle: row.subtitle,
		position: row.position,
		createdAt: row.created_at,
	};
}

function toMessage(row: MessageRow): Message {
	return {
		id: row.id,
		seq: row.seq,
		threadId: row.thread_id,
		role: row.role as MessageRole,
		kind: row.kind as MessageKind,
		text: row.text,
		createdAt: row.created_at,
	};
}

function toGoal(row: GoalRow): Goal {
	return {
		id: row.id,
		threadId: row.thread_id,
		title: row.title,
		weekLabel: row.week_label,
		status: row.status as GoalStatus,
		progress: row.progress,
		deltaLabel: row.delta_label,
		nextCheck: row.next_check,
		plan: row.plan,
	};
}

function toAttachment(row: AttachmentRow): Attachment {
	return {
		id: row.id,
		messageId: row.message_id,
		filename: row.filename,
		mime: row.mime,
		size: row.size,
		createdAt: row.created_at,
	};
}

function toTask(row: TaskRow, steps: TaskStep[]): Task {
	return {
		id: row.id,
		threadId: row.thread_id,
		title: row.title,
		status: row.status as TaskStatus,
		workerLabel: row.worker_label,
		createdAt: row.created_at,
		steps,
	};
}

function toTaskStep(row: TaskStepRow): TaskStep {
	return {
		id: row.id,
		position: row.position,
		title: row.title,
		state: row.state as TaskStepState,
	};
}

function toApproval(row: ApprovalRow): Approval {
	return {
		id: row.id,
		taskId: row.task_id,
		threadId: row.thread_id,
		title: row.title,
		scope: row.scope,
		status: row.status as ApprovalStatus,
		createdAt: row.created_at,
		resolvedAt: row.resolved_at,
	};
}

function clampProgress(progress: number): number {
	return Math.max(0, Math.min(100, Math.round(progress)));
}
