// Keeps the nightly reflection switch and last-run status next to long-term memory (ADR 0041).
import type { DatabaseSync } from "node:sqlite";

export type ReflectionStatus =
	| "succeeded"
	| "skipped_no_new_messages"
	| "skipped_needs_review"
	| "skipped_disabled"
	| "failed";
export type ReflectionSkipStatus = Exclude<ReflectionStatus, "succeeded" | "failed">;

export const reflectionWindow = { start: "03:30", end: "07:30" } as const;

export type ReflectionState = {
	enabled: boolean;
	timeZone: string;
	windowStart: string;
	windowEnd: string;
	lastRunAt: number | null;
	lastStatus: ReflectionStatus | null;
	lastAddedCount: number;
	lastUpdatedCount: number;
	lastErrorSummary: string | null;
};

type Row = {
	enabled: number;
	lastRunAt: number | null;
	lastStatus: ReflectionStatus | null;
	lastAddedCount: number;
	lastUpdatedCount: number;
	lastErrorSummary: string | null;
};

const columns =
	"enabled, last_run_at AS lastRunAt, last_status AS lastStatus, last_added_count AS lastAddedCount, last_updated_count AS lastUpdatedCount, last_error_summary AS lastErrorSummary";

export class MemoryReflection {
	readonly #db: DatabaseSync;
	readonly #timeZone: string;

	constructor(db: DatabaseSync, timeZone: string) {
		this.#db = db;
		this.#timeZone = timeZone;
		this.#migrate();
	}

	state(): ReflectionState {
		const row = this.#db.prepare(`SELECT ${columns} FROM memory_reflection WHERE id = 1`).get() as Row;
		return {
			enabled: row.enabled === 1,
			timeZone: this.#timeZone,
			windowStart: reflectionWindow.start,
			windowEnd: reflectionWindow.end,
			lastRunAt: row.lastRunAt,
			lastStatus: row.lastStatus,
			lastAddedCount: row.lastAddedCount,
			lastUpdatedCount: row.lastUpdatedCount,
			lastErrorSummary: row.lastErrorSummary,
		};
	}

	setEnabled(enabled: boolean): ReflectionState {
		this.#db.prepare("UPDATE memory_reflection SET enabled = ? WHERE id = 1").run(enabled ? 1 : 0);
		return this.state();
	}

	/** The newest user message the last successful reflection covered. */
	lastReflectedMessageAt(): number | null {
		const row = this.#db
			.prepare("SELECT last_reflected_message_at AS at FROM memory_reflection WHERE id = 1")
			.get() as { at: number | null };
		return row.at;
	}

	/** The local calendar day of the last recorded run, successful or skipped. */
	lastRunDate(): string | null {
		const row = this.#db.prepare("SELECT last_run_date AS date FROM memory_reflection WHERE id = 1").get() as {
			date: string | null;
		};
		return row.date;
	}

	recordSkipped(status: ReflectionSkipStatus, at: number, date: string): ReflectionState {
		this.#db
			.prepare(
				`UPDATE memory_reflection
				SET last_run_date = ?, last_run_at = ?, last_status = ?,
					last_added_count = 0, last_updated_count = 0, last_error_summary = NULL
				WHERE id = 1`,
			)
			.run(date, at, status);
		return this.state();
	}

	recordSucceeded(at: number, date: string, reflectedAt: number, added: number, updated: number): ReflectionState {
		this.#db
			.prepare(
				`UPDATE memory_reflection
				SET last_run_date = ?, last_run_at = ?, last_status = 'succeeded',
					last_added_count = ?, last_updated_count = ?, last_error_summary = NULL,
					last_reflected_message_at = ?
				WHERE id = 1`,
			)
			.run(date, at, added, updated, reflectedAt);
		return this.state();
	}

	recordFailed(at: number, date: string, errorSummary: string): ReflectionState {
		this.#db
			.prepare(
				`UPDATE memory_reflection
				SET last_run_date = ?, last_run_at = ?, last_status = 'failed',
					last_added_count = 0, last_updated_count = 0, last_error_summary = ?
				WHERE id = 1`,
			)
			.run(date, at, errorSummary);
		return this.state();
	}

	#migrate(): void {
		const { user_version: version } = this.#db.prepare("PRAGMA user_version").get() as { user_version: number };
		if (version >= 3) return;
		try {
			this.#db.exec(`
				BEGIN IMMEDIATE;
				CREATE TABLE IF NOT EXISTS memory_reflection (
					id INTEGER PRIMARY KEY CHECK (id = 1),
					enabled INTEGER NOT NULL DEFAULT 1,
					last_reflected_message_at INTEGER,
					last_run_date TEXT,
					last_run_at INTEGER,
					last_status TEXT CHECK (last_status IN ('succeeded', 'skipped_no_new_messages', 'skipped_needs_review', 'skipped_disabled', 'failed')),
					last_added_count INTEGER NOT NULL DEFAULT 0,
					last_updated_count INTEGER NOT NULL DEFAULT 0,
					last_error_summary TEXT
				) STRICT;
				INSERT OR IGNORE INTO memory_reflection (id) VALUES (1);
				PRAGMA user_version = 3;
				COMMIT;
			`);
		} catch (error) {
			if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
			throw error;
		}
	}
}
