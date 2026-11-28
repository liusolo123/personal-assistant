// Owns the durable queue and the single writer lock for the main thread.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AttachmentStore } from "./attachment-store.ts";
import { OutputStore } from "./output-store.ts";
import type { RequestErrorCode } from "./request-error.ts";

export type RequestStatus = "queued" | "running" | "completed" | "interrupted" | "failed";

/** A completed row the assistant wrote itself, with no user message behind it. */
export type RequestDisplayKind = "persona_onboarding";

export type ProactiveMessageMeta = {
	kind: "scheduled_report" | "manual_test_run" | "direct_reminder" | "scheduled_failure";
	jobId: string;
	jobTitle: string;
	runId: string;
};

export type RequestRow = {
	seq: number;
	requestId: string;
	receivedAt: number;
	status: RequestStatus;
	durationMs: number | null;
	modelName: string | null;
	text: string | null;
	errorCode: RequestErrorCode | null;
	errorSummary: string | null;
	proactiveMeta?: ProactiveMessageMeta | null;
	displayKind: RequestDisplayKind | null;
};

export type HistoryRequest = { sourceId: string; quote: boolean; question: string };
export type QueuedRequest = RequestRow & { text: string; history?: HistoryRequest };
export type InsertRow = { insertId: string; requestId: string; text: string };

const columns =
	"seq, request_id AS requestId, received_at AS receivedAt, status, duration_ms AS durationMs, model_name AS modelName, text, error_code AS errorCode, error_summary AS errorSummary, proactive_meta AS proactiveMetaRaw, display_kind AS displayKind";

type RawRequestRow = Omit<RequestRow, "proactiveMeta" | "displayKind"> & {
	proactiveMetaRaw?: string | null;
	displayKind?: string | null;
};

function hydrateRow(row: RawRequestRow): RequestRow {
	const { proactiveMetaRaw, displayKind, ...rest } = row;
	// Only this process writes the column, so an unexpected value is treated as a normal turn.
	const kind: RequestDisplayKind | null = displayKind === "persona_onboarding" ? displayKind : null;
	if (!proactiveMetaRaw) return { ...rest, displayKind: kind };
	return { ...rest, displayKind: kind, proactiveMeta: JSON.parse(proactiveMetaRaw) as ProactiveMessageMeta };
}
const insertColumns = "insert_id AS insertId, request_id AS requestId, text";

/** Cheaply checks whether a thread queue has unfinished work without acquiring its writer lock or opening Pi. */
export function hasPendingRequests(dataDir: string): boolean {
	const path = join(dataDir, "main-queue.db");
	if (!existsSync(path)) return false;
	try {
		const db = new DatabaseSync(path, { readOnly: true });
		try {
			return db.prepare("SELECT 1 FROM requests WHERE status IN ('queued', 'running') LIMIT 1").get() !== undefined;
		} finally {
			db.close();
		}
	} catch {
		// Unrecovered WAL or unreadable state after a crash should trigger full recovery on open.
		return true;
	}
}

export class RequestStore {
	readonly attachments: AttachmentStore;
	readonly outputs: OutputStore;
	readonly #lock: DatabaseSync;
	readonly #db: DatabaseSync;

	constructor(dataDir: string) {
		mkdirSync(dataDir, { recursive: true, mode: 0o700 });
		// A separate database holds the OS lock without blocking the queue's own commits.
		// SQLite releases it on process death; never unlink this file to release the lock.
		this.#lock = new DatabaseSync(join(dataDir, "main-writer.db"));
		try {
			this.#lock.exec("BEGIN EXCLUSIVE");
		} catch (cause) {
			this.#lock.close();
			throw new Error(`cannot acquire the main thread writer lock in ${dataDir}`, { cause });
		}
		try {
			this.#db = openQueue(join(dataDir, "main-queue.db"));
			let attachments: AttachmentStore | undefined;
			try {
				attachments = new AttachmentStore(this.#db, dataDir);
				this.attachments = attachments;
				this.outputs = new OutputStore(this.#db, dataDir);
			} catch (error) {
				attachments?.close();
				this.#db.close();
				throw error;
			}
		} catch (error) {
			this.#lock.close();
			throw error;
		}
	}

	get sessionId(): string | null {
		const row = this.#db.prepare("SELECT session_id AS id FROM main_thread WHERE singleton = 1").get();
		// The schema and initial insert guarantee a single nullable text value.
		return (row as { id: string | null }).id;
	}

	bindSession(id: string): void {
		this.#db.prepare("UPDATE main_thread SET session_id = ? WHERE singleton = 1").run(id);
	}

	getModelSelection(): { modelKey: string | null; thinkingLevel: string | null } {
		const row = this.#db
			.prepare("SELECT model_key AS modelKey, thinking_level AS thinkingLevel FROM main_thread WHERE singleton = 1")
			.get() as { modelKey: string | null; thinkingLevel: string | null };
		return row;
	}

	setModelSelection(modelKey: string | null, thinkingLevel: string | null): void {
		this.#db
			.prepare("UPDATE main_thread SET model_key = ?, thinking_level = ? WHERE singleton = 1")
			.run(modelKey, thinkingLevel);
	}

	accept(
		requestId: string,
		text: string,
		receivedAt: number,
		history?: HistoryRequest,
		attachmentDigest?: string,
	): { row: RequestRow; inserted: boolean } | undefined {
		this.#db.exec("BEGIN");
		let inserted: boolean;
		try {
			const { changes } = this.#db
				.prepare(
					"INSERT OR IGNORE INTO requests (request_id, received_at, status, text) VALUES (?, ?, 'queued', ?)",
				)
				.run(requestId, receivedAt, text);
			inserted = changes === 1;
			if (inserted && !this.attachments.commit(requestId, attachmentDigest)) {
				this.#db.exec("ROLLBACK");
				return;
			}
			if (inserted && history) {
				this.#db
					.prepare("INSERT INTO history_requests VALUES (?, ?, ?, ?)")
					.run(requestId, history.sourceId, Number(history.quote), history.question);
			}
			this.#db.exec("COMMIT");
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
		// The insert or an earlier acceptance guarantees this row; only this process writes it.
		return { row: this.get(requestId) as RequestRow, inserted };
	}

	acceptResend(
		requestId: string,
		sourceRequestId: string,
		text: string,
		receivedAt: number,
		includeAttachments: boolean,
		history?: HistoryRequest,
	): { kind: "accepted"; row: RequestRow; inserted: boolean } | { kind: "attachments_deleted" } {
		this.#db.exec("BEGIN");
		let createdClones: string[] = [];
		try {
			const { changes } = this.#db
				.prepare(
					"INSERT OR IGNORE INTO requests (request_id, received_at, status, text) VALUES (?, ?, 'queued', ?)",
				)
				.run(requestId, receivedAt, text);
			const inserted = changes === 1;
			if (inserted && includeAttachments) {
				const cloned = this.attachments.cloneForRequest(sourceRequestId, requestId);
				if (cloned.kind === "deleted") {
					this.#db.exec("ROLLBACK");
					return { kind: "attachments_deleted" };
				}
				createdClones = cloned.createdIds;
			}
			if (inserted && history) {
				this.#db
					.prepare("INSERT INTO history_requests VALUES (?, ?, ?, ?)")
					.run(requestId, history.sourceId, Number(history.quote), history.question);
			}
			this.#db.exec("COMMIT");
			return { kind: "accepted", row: this.get(requestId) as RequestRow, inserted };
		} catch (error) {
			this.#db.exec("ROLLBACK");
			this.attachments.discardClones(createdClones);
			throw error;
		}
	}

	acceptProactive(
		requestId: string,
		receivedAt: number,
		meta: ProactiveMessageMeta,
		metadata?: { durationMs?: number; modelName?: string | null },
	): RequestRow {
		this.#db
			.prepare(
				"INSERT OR IGNORE INTO requests (request_id, received_at, status, text, duration_ms, model_name, proactive_meta) VALUES (?, ?, 'completed', NULL, ?, ?, ?)",
			)
			.run(requestId, receivedAt, metadata?.durationMs ?? null, metadata?.modelName ?? null, JSON.stringify(meta));
		return this.get(requestId) as RequestRow;
	}

	/** Records the static onboarding message as a completed turn with no user text and no notification. */
	acceptPersonaOnboarding(requestId: string, receivedAt: number): RequestRow {
		this.#db
			.prepare(
				"INSERT OR IGNORE INTO requests (request_id, received_at, status, text, display_kind) VALUES (?, ?, 'completed', NULL, 'persona_onboarding')",
			)
			.run(requestId, receivedAt);
		return this.get(requestId) as RequestRow;
	}

	get(requestId: string): RequestRow | undefined {
		const row = this.#db.prepare(`SELECT ${columns} FROM requests WHERE request_id = ?`).get(requestId) as
			| RawRequestRow
			| undefined;
		return row ? hydrateRow(row) : undefined;
	}

	getInsert(insertId: string): InsertRow | undefined {
		return this.#db.prepare(`SELECT ${insertColumns} FROM insertions WHERE insert_id = ?`).get(insertId) as
			| InsertRow
			| undefined;
	}

	insertions(requestId: string): InsertRow[] {
		return this.#db
			.prepare(`SELECT ${insertColumns} FROM insertions WHERE request_id = ? ORDER BY seq`)
			.all(requestId) as InsertRow[];
	}

	insertionsForRequests(requestIds: readonly string[]): Map<string, InsertRow[]> {
		const grouped = new Map<string, InsertRow[]>();
		if (!requestIds.length) return grouped;
		const placeholders = requestIds.map(() => "?").join(", ");
		const rows = this.#db
			.prepare(`SELECT ${insertColumns} FROM insertions WHERE request_id IN (${placeholders}) ORDER BY seq`)
			.all(...requestIds) as InsertRow[];
		for (const row of rows) {
			const list = grouped.get(row.requestId);
			if (list) list.push(row);
			else grouped.set(row.requestId, [row]);
		}
		return grouped;
	}

	acceptInsert({ insertId, requestId, text }: InsertRow): void {
		this.#db
			.prepare("INSERT INTO insertions (insert_id, request_id, text) VALUES (?, ?, ?)")
			.run(insertId, requestId, text);
	}

	promoteQueuedToInsert(
		targetRequestId: string,
		queuedRequestId: string,
	): (InsertRow & { receivedAt: number }) | undefined {
		if (targetRequestId === queuedRequestId) return undefined;
		this.#db.exec("BEGIN");
		try {
			const queued = this.#db
				.prepare(`SELECT ${columns} FROM requests WHERE request_id = ? AND status = 'queued'`)
				.get(queuedRequestId) as RequestRow | undefined;
			if (!queued?.text?.trim()) {
				this.#db.exec("ROLLBACK");
				return undefined;
			}
			const hasHistory =
				this.#db.prepare("SELECT 1 FROM history_requests WHERE request_id = ?").get(queuedRequestId) !== undefined;
			if (hasHistory || this.attachments.forRequest(queuedRequestId).length > 0) {
				this.#db.exec("ROLLBACK");
				return undefined;
			}
			const { changes } = this.#db
				.prepare("DELETE FROM requests WHERE request_id = ? AND status = 'queued'")
				.run(queuedRequestId);
			if (changes !== 1) {
				this.#db.exec("ROLLBACK");
				return undefined;
			}
			this.#db
				.prepare("INSERT INTO insertions (insert_id, request_id, text) VALUES (?, ?, ?)")
				.run(queuedRequestId, targetRequestId, queued.text);
			this.#db.exec("COMMIT");
			return {
				insertId: queuedRequestId,
				requestId: targetRequestId,
				text: queued.text,
				receivedAt: queued.receivedAt,
			};
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
	}

	queued(): QueuedRequest | undefined {
		// The CHECK constraint guarantees that queued requests still have their input.
		const raw = this.#db
			.prepare(`SELECT ${columns} FROM requests WHERE status = 'queued' ORDER BY seq LIMIT 1`)
			.get() as (RawRequestRow & { text: string }) | undefined;
		if (!raw) return;
		const row = hydrateRow(raw) as RequestRow & { text: string };
		const lookup = this.#db
			.prepare("SELECT source_id AS sourceId, quote, question FROM history_requests WHERE request_id = ?")
			.get(row.requestId) as (Omit<HistoryRequest, "quote"> & { quote: 0 | 1 }) | undefined;
		return lookup ? { ...row, history: { ...lookup, quote: lookup.quote === 1 } } : row;
	}

	list(): RequestRow[] {
		// All field types and statuses are constrained by the queue schema.
		return (this.#db.prepare(`SELECT ${columns} FROM requests ORDER BY seq`).all() as RawRequestRow[]).map(
			hydrateRow,
		);
	}

	page(limit: number, before?: number): { rows: RequestRow[]; hasMore: boolean } {
		const fetched = (
			(before === undefined
				? this.#db.prepare(`SELECT ${columns} FROM requests ORDER BY seq DESC LIMIT ?`).all(limit + 1)
				: this.#db
						.prepare(`SELECT ${columns} FROM requests WHERE seq < ? ORDER BY seq DESC LIMIT ?`)
						.all(before, limit + 1)) as RawRequestRow[]
		).map(hydrateRow);
		const hasMore = fetched.length > limit;
		return { rows: fetched.slice(0, limit).reverse(), hasMore };
	}

	priorRequest(requestId: string): RequestRow | undefined {
		const row = this.#db
			.prepare(`SELECT ${columns} FROM requests WHERE seq <
			(SELECT seq FROM requests WHERE request_id = ?) ORDER BY seq DESC LIMIT 1`)
			.get(requestId) as RawRequestRow | undefined;
		return row ? hydrateRow(row) : undefined;
	}

	markAwaitingAttachment(requestId: string): void {
		this.#db.prepare("INSERT INTO attachment_waits VALUES (?)").run(requestId);
	}

	awaitsAttachment(requestId: string): boolean {
		return this.#db.prepare("SELECT 1 FROM attachment_waits WHERE request_id = ?").get(requestId) !== undefined;
	}

	start(requestId: string): void {
		this.#db.prepare("UPDATE requests SET status = 'running' WHERE request_id = ?").run(requestId);
	}

	handOff(requestId: string): void {
		this.#db.prepare("UPDATE requests SET text = NULL WHERE request_id = ?").run(requestId);
	}

	finish(
		requestId: string,
		status: "completed" | "interrupted" | "failed",
		error?: { code: RequestErrorCode; summary: string },
		metadata?: { durationMs: number; modelName: string | null },
	): void {
		this.#db
			.prepare(
				"UPDATE requests SET status = ?, error_code = ?, error_summary = ?, duration_ms = ?, model_name = ? WHERE request_id = ?",
			)
			.run(
				status,
				error?.code ?? null,
				error?.summary ?? null,
				metadata?.durationMs ?? null,
				metadata?.modelName ?? null,
				requestId,
			);
	}

	close(): void {
		this.attachments.close();
		this.#db.close();
		this.#lock.close();
	}
}

function openQueue(path: string): DatabaseSync {
	const db = new DatabaseSync(path);
	try {
		db.exec(`
			PRAGMA journal_mode = WAL;
			PRAGMA synchronous = FULL;
			CREATE TABLE IF NOT EXISTS main_thread (
				singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
				session_id TEXT
			) STRICT;
			INSERT OR IGNORE INTO main_thread (singleton) VALUES (1);
			CREATE TABLE IF NOT EXISTS requests (
				seq INTEGER PRIMARY KEY,
				request_id TEXT NOT NULL UNIQUE,
				received_at INTEGER NOT NULL,
				status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'interrupted', 'failed')),
				text TEXT CHECK (status <> 'queued' OR text IS NOT NULL)
			) STRICT;
			CREATE INDEX IF NOT EXISTS pending_requests ON requests (seq) WHERE status = 'queued';
			CREATE TABLE IF NOT EXISTS insertions (
				seq INTEGER PRIMARY KEY,
				insert_id TEXT NOT NULL UNIQUE,
				request_id TEXT NOT NULL REFERENCES requests(request_id),
				text TEXT NOT NULL
			) STRICT;
			CREATE INDEX IF NOT EXISTS insertions_by_request ON insertions (request_id, seq);
			CREATE TABLE IF NOT EXISTS history_requests (
				request_id TEXT PRIMARY KEY REFERENCES requests(request_id),
				source_id TEXT NOT NULL,
				quote INTEGER NOT NULL CHECK (quote IN (0, 1)),
				question TEXT NOT NULL
			) STRICT;
			CREATE TABLE IF NOT EXISTS attachment_waits (
				request_id TEXT PRIMARY KEY REFERENCES requests(request_id)
			) STRICT;
		`);
		if (!db.prepare("SELECT 1 FROM pragma_table_info('requests') WHERE name = 'error_code'").get()) {
			db.exec("ALTER TABLE requests ADD COLUMN error_code TEXT");
		}
		if (!db.prepare("SELECT 1 FROM pragma_table_info('requests') WHERE name = 'error_summary'").get()) {
			db.exec("ALTER TABLE requests ADD COLUMN error_summary TEXT");
		}
		if (!db.prepare("SELECT 1 FROM pragma_table_info('requests') WHERE name = 'duration_ms'").get()) {
			db.exec("ALTER TABLE requests ADD COLUMN duration_ms INTEGER");
		}
		if (!db.prepare("SELECT 1 FROM pragma_table_info('requests') WHERE name = 'model_name'").get()) {
			db.exec("ALTER TABLE requests ADD COLUMN model_name TEXT");
		}
		if (!db.prepare("SELECT 1 FROM pragma_table_info('requests') WHERE name = 'proactive_meta'").get()) {
			db.exec("ALTER TABLE requests ADD COLUMN proactive_meta TEXT");
		}
		if (!db.prepare("SELECT 1 FROM pragma_table_info('requests') WHERE name = 'display_kind'").get()) {
			db.exec("ALTER TABLE requests ADD COLUMN display_kind TEXT");
		}
		if (!db.prepare("SELECT 1 FROM pragma_table_info('main_thread') WHERE name = 'model_key'").get()) {
			db.exec("ALTER TABLE main_thread ADD COLUMN model_key TEXT");
		}
		if (!db.prepare("SELECT 1 FROM pragma_table_info('main_thread') WHERE name = 'thinking_level'").get()) {
			db.exec("ALTER TABLE main_thread ADD COLUMN thinking_level TEXT");
		}
		return db;
	} catch (error) {
		db.close();
		throw new Error(`cannot open the main thread queue at ${path}`, { cause: error });
	}
}
