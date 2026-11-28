// Persists per-account scheduled jobs, bounded run history, and proactive notifications in SQLite.
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { computeNextRunAt, type JobSchedule } from "./proactive-schedule.ts";

export const maxActiveJobs = 50;
export const maxRunsPerJob = 20;
const maxTitleLength = 60;
const maxPromptLength = 4000;
const maxReminderLength = 2000;
const maxNotificationsRetained = 200;

export type JobMode = "agent_run" | "direct_reminder";
export type JobStatus = "active" | "paused" | "completed";
export type RunTrigger = "scheduled" | "catch_up" | "manual";
export type RunStatus = "running" | "succeeded" | "failed" | "skipped";
export type NotificationKind = "scheduled_report" | "scheduled_failure" | "direct_reminder" | "long_reply";

export type ScheduledJob = {
	id: string;
	title: string;
	mode: JobMode;
	status: JobStatus;
	schedule: JobSchedule;
	prompt: string | null;
	reminderText: string | null;
	nextRunAt: number | null;
	lastRunAt: number | null;
	lastStatus: Exclude<RunStatus, "running"> | null;
	lastReportText: string | null;
	createdAt: number;
	updatedAt: number;
};

export type JobRun = {
	id: string;
	jobId: string;
	trigger: RunTrigger;
	scheduledFor: number | null;
	status: RunStatus;
	attempts: number;
	startedAt: number;
	finishedAt: number | null;
	durationMs: number | null;
	errorSummary: string | null;
	messageRequestId: string | null;
};

export type ProactiveNotification = {
	seq: number;
	id: string;
	kind: NotificationKind;
	title: string;
	body: string;
	threadId: string;
	requestId: string | null;
	jobId: string | null;
	createdAt: number;
	readAt: number | null;
};

export type NotificationSummary = {
	unreadTotal: number;
	byThread: Record<string, number>;
	items: ProactiveNotification[];
};

type RawJobRow = {
	id: string;
	title: string;
	mode: JobMode;
	status: JobStatus;
	schedule_json: string;
	prompt: string | null;
	reminder_text: string | null;
	next_run_at: number | null;
	last_run_at: number | null;
	last_status: Exclude<RunStatus, "running"> | null;
	last_report_text: string | null;
	created_at: number;
	updated_at: number;
};

type RawRunRow = {
	id: string;
	job_id: string;
	trigger: RunTrigger;
	scheduled_for: number | null;
	status: RunStatus;
	attempts: number;
	started_at: number;
	finished_at: number | null;
	duration_ms: number | null;
	error_summary: string | null;
	message_request_id: string | null;
};

type RawNotificationRow = {
	seq: number;
	id: string;
	kind: NotificationKind;
	title: string;
	body: string;
	thread_id: string;
	request_id: string | null;
	job_id: string | null;
	created_at: number;
	read_at: number | null;
};

export function validJobTitle(value: string): boolean {
	return value.length >= 1 && value.length <= maxTitleLength && value.isWellFormed() && !/[\p{Cc}\p{Cs}]/u.test(value);
}

export function validJobBody(value: string, mode: JobMode): boolean {
	const limit = mode === "agent_run" ? maxPromptLength : maxReminderLength;
	return value.length >= 1 && value.length <= limit && value.isWellFormed() && !value.includes("\0");
}

export class ProactiveStore {
	readonly #db: DatabaseSync;
	readonly #timeZone: string;
	readonly #now: () => number;
	readonly #taskListeners = new Set<() => void>();
	readonly #notificationListeners = new Set<() => void>();
	readonly #notificationAddedListeners = new Set<(notification: ProactiveNotification) => void>();

	constructor(dataDir: string, timeZone = "Asia/Shanghai", now = Date.now) {
		this.#timeZone = timeZone;
		this.#now = now;
		mkdirSync(dataDir, { recursive: true, mode: 0o700 });
		this.#db = new DatabaseSync(join(dataDir, "proactive.db"));
		try {
			this.#db.exec(`
				PRAGMA journal_mode = WAL;
				PRAGMA synchronous = FULL;
				PRAGMA foreign_keys = ON;
				CREATE TABLE IF NOT EXISTS scheduled_jobs (
					id TEXT PRIMARY KEY,
					title TEXT NOT NULL,
					mode TEXT NOT NULL CHECK (mode IN ('agent_run', 'direct_reminder')),
					status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'completed')),
					schedule_json TEXT NOT NULL,
					prompt TEXT,
					reminder_text TEXT,
					next_run_at INTEGER,
					last_run_at INTEGER,
					last_status TEXT CHECK (last_status IS NULL OR last_status IN ('succeeded', 'failed', 'skipped')),
					last_report_text TEXT,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL
				) STRICT;
				CREATE INDEX IF NOT EXISTS scheduled_jobs_due ON scheduled_jobs (status, next_run_at);
				CREATE TABLE IF NOT EXISTS job_runs (
					seq INTEGER PRIMARY KEY,
					id TEXT NOT NULL UNIQUE,
					job_id TEXT NOT NULL REFERENCES scheduled_jobs(id) ON DELETE CASCADE,
					trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'catch_up', 'manual')),
					scheduled_for INTEGER,
					status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'skipped')),
					attempts INTEGER NOT NULL DEFAULT 1,
					started_at INTEGER NOT NULL,
					finished_at INTEGER,
					duration_ms INTEGER,
					error_summary TEXT,
					message_request_id TEXT
				) STRICT;
				CREATE INDEX IF NOT EXISTS job_runs_by_job ON job_runs (job_id, seq DESC);
				CREATE TABLE IF NOT EXISTS notifications (
					seq INTEGER PRIMARY KEY,
					id TEXT NOT NULL UNIQUE,
					dedupe_key TEXT UNIQUE,
					kind TEXT NOT NULL CHECK (kind IN ('scheduled_report', 'scheduled_failure', 'direct_reminder', 'long_reply')),
					title TEXT NOT NULL,
					body TEXT NOT NULL,
					thread_id TEXT NOT NULL,
					request_id TEXT,
					job_id TEXT,
					created_at INTEGER NOT NULL,
					read_at INTEGER
				) STRICT;
				CREATE INDEX IF NOT EXISTS notifications_unread ON notifications (thread_id, seq DESC) WHERE read_at IS NULL;
			`);
			// Mark any runs interrupted by a prior crash/restart as failed.
			const nowMs = this.#now();
			this.#db
				.prepare(
					"UPDATE job_runs SET status = 'failed', finished_at = ?, error_summary = '服务重启导致执行中断' WHERE status = 'running'",
				)
				.run(nowMs);
		} catch (error) {
			this.#db.close();
			throw error;
		}
	}

	get timeZone(): string {
		return this.#timeZone;
	}

	close(): void {
		this.#db.close();
	}

	subscribeTasks(listener: () => void): () => void {
		this.#taskListeners.add(listener);
		return () => this.#taskListeners.delete(listener);
	}

	subscribeNotifications(listener: () => void): () => void {
		this.#notificationListeners.add(listener);
		return () => this.#notificationListeners.delete(listener);
	}

	subscribeNotificationAdded(listener: (notification: ProactiveNotification) => void): () => void {
		this.#notificationAddedListeners.add(listener);
		return () => this.#notificationAddedListeners.delete(listener);
	}

	#emitTasks(): void {
		for (const listener of this.#taskListeners) listener();
	}

	#emitNotifications(): void {
		for (const listener of this.#notificationListeners) listener();
	}

	#emitNotificationAdded(notification: ProactiveNotification): void {
		for (const listener of this.#notificationAddedListeners) listener(notification);
	}

	activeJobCount(): number {
		const row = this.#db.prepare("SELECT COUNT(*) AS count FROM scheduled_jobs WHERE status = 'active'").get() as {
			count: number;
		};
		return row.count;
	}

	listJobs(): ScheduledJob[] {
		const rows = this.#db
			.prepare(
				`SELECT * FROM scheduled_jobs
				 ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END,
				          COALESCE(next_run_at, 9223372036854775807) ASC,
				          updated_at DESC`,
			)
			.all() as RawJobRow[];
		return rows.map(toJob);
	}

	getJob(id: string): ScheduledJob | undefined {
		const row = this.#db.prepare("SELECT * FROM scheduled_jobs WHERE id = ?").get(id) as RawJobRow | undefined;
		return row ? toJob(row) : undefined;
	}

	createJob(input: {
		title: string;
		mode: JobMode;
		schedule: JobSchedule;
		prompt?: string;
		reminderText?: string;
	}): { kind: "created"; job: ScheduledJob } | { kind: "limit" } | { kind: "past_once" } {
		if (this.activeJobCount() >= maxActiveJobs) return { kind: "limit" };
		const now = this.#now();
		const nextRunAt = computeNextRunAt(input.schedule, now, this.#timeZone);
		if (nextRunAt === null) return { kind: "past_once" };
		const id = randomUUID();
		this.#db
			.prepare(
				`INSERT INTO scheduled_jobs
				 (id, title, mode, status, schedule_json, prompt, reminder_text, next_run_at, created_at, updated_at)
				 VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				id,
				input.title,
				input.mode,
				JSON.stringify(input.schedule),
				input.mode === "agent_run" ? (input.prompt ?? null) : null,
				input.mode === "direct_reminder" ? (input.reminderText ?? null) : null,
				nextRunAt,
				now,
				now,
			);
		this.#emitTasks();
		return { kind: "created", job: this.getJob(id) as ScheduledJob };
	}

	updateJob(
		id: string,
		patch: {
			title?: string;
			schedule?: JobSchedule;
			prompt?: string;
			reminderText?: string;
			status?: "active" | "paused";
		},
	): { kind: "updated"; job: ScheduledJob } | { kind: "missing" | "limit" | "past_once" | "completed" } {
		const existing = this.getJob(id);
		if (!existing) return { kind: "missing" };
		const nextStatus = patch.status ?? existing.status;
		if (existing.status === "completed" && patch.schedule === undefined && patch.status === "active") {
			return { kind: "completed" };
		}
		if (existing.status !== "active" && nextStatus === "active" && this.activeJobCount() >= maxActiveJobs) {
			return { kind: "limit" };
		}
		const now = this.#now();
		const schedule = patch.schedule ?? existing.schedule;
		let nextRunAt = existing.nextRunAt;
		if (nextStatus === "active") {
			if (patch.schedule !== undefined || existing.status !== "active") {
				const computed = computeNextRunAt(schedule, now, this.#timeZone);
				if (computed === null) return { kind: "past_once" };
				nextRunAt = computed;
			}
		} else {
			nextRunAt = null;
		}
		const title = patch.title ?? existing.title;
		const prompt = existing.mode === "agent_run" ? (patch.prompt ?? existing.prompt) : null;
		const reminderText = existing.mode === "direct_reminder" ? (patch.reminderText ?? existing.reminderText) : null;
		this.#db
			.prepare(
				`UPDATE scheduled_jobs
				 SET title = ?, status = ?, schedule_json = ?, prompt = ?, reminder_text = ?, next_run_at = ?, updated_at = ?
				 WHERE id = ?`,
			)
			.run(title, nextStatus, JSON.stringify(schedule), prompt, reminderText, nextRunAt, now, id);
		this.#emitTasks();
		return { kind: "updated", job: this.getJob(id) as ScheduledJob };
	}

	deleteJob(id: string): boolean {
		const { changes } = this.#db.prepare("DELETE FROM scheduled_jobs WHERE id = ?").run(id);
		if (changes === 1) {
			this.#emitTasks();
			return true;
		}
		return false;
	}

	dueJobs(nowMs: number): ScheduledJob[] {
		const rows = this.#db
			.prepare(
				"SELECT * FROM scheduled_jobs WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC",
			)
			.all(nowMs) as RawJobRow[];
		return rows.map(toJob);
	}

	advanceScheduleAfterTrigger(job: ScheduledJob, referenceMs: number): void {
		const now = this.#now();
		if (job.schedule.kind === "once") {
			this.#db
				.prepare("UPDATE scheduled_jobs SET status = 'completed', next_run_at = NULL, updated_at = ? WHERE id = ?")
				.run(now, job.id);
		} else {
			const nextRunAt = computeNextRunAt(job.schedule, referenceMs, this.#timeZone);
			this.#db
				.prepare("UPDATE scheduled_jobs SET next_run_at = ?, updated_at = ? WHERE id = ? AND status = 'active'")
				.run(nextRunAt, now, job.id);
		}
		this.#emitTasks();
	}

	startRun(jobId: string, trigger: RunTrigger, scheduledFor: number | null): JobRun {
		const id = randomUUID();
		const startedAt = this.#now();
		this.#db
			.prepare(
				`INSERT INTO job_runs (id, job_id, trigger, scheduled_for, status, attempts, started_at)
				 VALUES (?, ?, ?, ?, 'running', 1, ?)`,
			)
			.run(id, jobId, trigger, scheduledFor, startedAt);
		this.#pruneRuns(jobId);
		this.#emitTasks();
		return this.getRun(id) as JobRun;
	}

	recordSkippedRun(job: ScheduledJob, scheduledFor: number, reason: string): JobRun {
		const id = randomUUID();
		const now = this.#now();
		this.#db
			.prepare(
				`INSERT INTO job_runs (id, job_id, trigger, scheduled_for, status, attempts, started_at, finished_at, duration_ms, error_summary)
				 VALUES (?, ?, 'scheduled', ?, 'skipped', 0, ?, ?, 0, ?)`,
			)
			.run(id, job.id, scheduledFor, now, now, reason);
		this.#db
			.prepare("UPDATE scheduled_jobs SET last_run_at = ?, last_status = 'skipped', updated_at = ? WHERE id = ?")
			.run(now, now, job.id);
		this.#pruneRuns(job.id);
		this.#emitTasks();
		return this.getRun(id) as JobRun;
	}

	finishRun(
		runId: string,
		jobId: string,
		outcome: {
			status: Exclude<RunStatus, "running">;
			attempts: number;
			durationMs: number;
			errorSummary?: string | null;
			messageRequestId?: string | null;
			reportText?: string | null;
		},
	): void {
		const finishedAt = this.#now();
		this.#db
			.prepare(
				`UPDATE job_runs
				 SET status = ?, attempts = ?, finished_at = ?, duration_ms = ?, error_summary = ?, message_request_id = ?
				 WHERE id = ?`,
			)
			.run(
				outcome.status,
				outcome.attempts,
				finishedAt,
				outcome.durationMs,
				outcome.errorSummary ?? null,
				outcome.messageRequestId ?? null,
				runId,
			);
		if (outcome.status === "succeeded" && outcome.reportText !== undefined) {
			this.#db
				.prepare(
					"UPDATE scheduled_jobs SET last_run_at = ?, last_status = ?, last_report_text = ?, updated_at = ? WHERE id = ?",
				)
				.run(finishedAt, outcome.status, outcome.reportText, finishedAt, jobId);
		} else {
			this.#db
				.prepare("UPDATE scheduled_jobs SET last_run_at = ?, last_status = ?, updated_at = ? WHERE id = ?")
				.run(finishedAt, outcome.status, finishedAt, jobId);
		}
		this.#emitTasks();
	}

	getRun(runId: string): JobRun | undefined {
		const row = this.#db.prepare("SELECT * FROM job_runs WHERE id = ?").get(runId) as RawRunRow | undefined;
		return row ? toRun(row) : undefined;
	}

	listRuns(jobId: string, limit = maxRunsPerJob): JobRun[] {
		const rows = this.#db
			.prepare("SELECT * FROM job_runs WHERE job_id = ? ORDER BY seq DESC LIMIT ?")
			.all(jobId, Math.min(limit, maxRunsPerJob)) as RawRunRow[];
		return rows.map(toRun);
	}

	#pruneRuns(jobId: string): void {
		this.#db
			.prepare(
				`DELETE FROM job_runs
				 WHERE job_id = ?
				   AND seq NOT IN (SELECT seq FROM job_runs WHERE job_id = ? ORDER BY seq DESC LIMIT ?)`,
			)
			.run(jobId, jobId, maxRunsPerJob);
	}

	addNotification(input: {
		dedupeKey?: string;
		kind: NotificationKind;
		title: string;
		body: string;
		threadId: string;
		requestId?: string | null;
		jobId?: string | null;
	}): ProactiveNotification | undefined {
		const id = randomUUID();
		const createdAt = this.#now();
		const { changes } = this.#db
			.prepare(
				`INSERT OR IGNORE INTO notifications
				 (id, dedupe_key, kind, title, body, thread_id, request_id, job_id, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				id,
				input.dedupeKey ?? null,
				input.kind,
				input.title,
				input.body,
				input.threadId,
				input.requestId ?? null,
				input.jobId ?? null,
				createdAt,
			);
		if (changes !== 1) return undefined;
		this.#db
			.prepare(
				"DELETE FROM notifications WHERE seq NOT IN (SELECT seq FROM notifications ORDER BY seq DESC LIMIT ?)",
			)
			.run(maxNotificationsRetained);
		const row = this.#db.prepare("SELECT * FROM notifications WHERE id = ?").get(id) as RawNotificationRow;
		const notification = toNotification(row);
		this.#emitNotifications();
		this.#emitNotificationAdded(notification);
		return notification;
	}

	latestNotificationSeq(): number {
		const row = this.#db.prepare("SELECT MAX(seq) AS seq FROM notifications").get() as { seq: number | null };
		return row.seq ?? 0;
	}

	listNotificationsAfter(afterSeq: number, limit = 50): ProactiveNotification[] {
		const rows = this.#db
			.prepare("SELECT * FROM notifications WHERE seq > ? ORDER BY seq ASC LIMIT ?")
			.all(afterSeq, limit) as RawNotificationRow[];
		return rows.map(toNotification);
	}

	notificationSummary(limit = 30): NotificationSummary {
		const unreadRows = this.#db
			.prepare(
				"SELECT thread_id AS threadId, COUNT(*) AS count FROM notifications WHERE read_at IS NULL GROUP BY thread_id",
			)
			.all() as { threadId: string; count: number }[];
		const byThread: Record<string, number> = {};
		let unreadTotal = 0;
		for (const row of unreadRows) {
			byThread[row.threadId] = row.count;
			unreadTotal += row.count;
		}
		const items = (
			this.#db.prepare("SELECT * FROM notifications ORDER BY seq DESC LIMIT ?").all(limit) as RawNotificationRow[]
		).map(toNotification);
		return { unreadTotal, byThread, items };
	}

	markNotificationsRead(filter: { threadId?: string; ids?: string[] }): number {
		const now = this.#now();
		let changed = 0;
		if (filter.threadId) {
			const { changes } = this.#db
				.prepare("UPDATE notifications SET read_at = ? WHERE thread_id = ? AND read_at IS NULL")
				.run(now, filter.threadId);
			changed = Number(changes);
		} else if (filter.ids?.length) {
			const placeholders = filter.ids.map(() => "?").join(", ");
			const { changes } = this.#db
				.prepare(`UPDATE notifications SET read_at = ? WHERE id IN (${placeholders}) AND read_at IS NULL`)
				.run(now, ...filter.ids);
			changed = Number(changes);
		}
		if (changed > 0) this.#emitNotifications();
		return changed;
	}
}

function toJob(row: RawJobRow): ScheduledJob {
	return {
		id: row.id,
		title: row.title,
		mode: row.mode,
		status: row.status,
		schedule: JSON.parse(row.schedule_json) as JobSchedule,
		prompt: row.prompt,
		reminderText: row.reminder_text,
		nextRunAt: row.next_run_at,
		lastRunAt: row.last_run_at,
		lastStatus: row.last_status,
		lastReportText: row.last_report_text,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

function toRun(row: RawRunRow): JobRun {
	return {
		id: row.id,
		jobId: row.job_id,
		trigger: row.trigger,
		scheduledFor: row.scheduled_for,
		status: row.status,
		attempts: row.attempts,
		startedAt: row.started_at,
		finishedAt: row.finished_at,
		durationMs: row.duration_ms,
		errorSummary: row.error_summary,
		messageRequestId: row.message_request_id,
	};
}

function toNotification(row: RawNotificationRow): ProactiveNotification {
	return {
		seq: row.seq,
		id: row.id,
		kind: row.kind,
		title: row.title,
		body: row.body,
		threadId: row.thread_id,
		requestId: row.request_id,
		jobId: row.job_id,
		createdAt: row.created_at,
		readAt: row.read_at,
	};
}
