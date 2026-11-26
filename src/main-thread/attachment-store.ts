// Owns a conversation's private attachment files and their queue metadata.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { type Attachment, type AttachmentFormat, attachmentLimit } from "./attachment-formats.ts";

export type AttachmentUse = { read: () => Uint8Array; path?: string; release: () => void };
type Upload = { id: string; requestId: string; name: string; format: AttachmentFormat; bytes: Buffer };
const columns = "id, name, format, size, (original IS NULL AND file_digest IS NULL) AS deleted";
type Row = Omit<Attachment, "deleted"> & { deleted: 0 | 1 };
const draftTtl = 24 * 60 * 60 * 1000;

export class AttachmentStore {
	readonly #db: DatabaseSync;
	readonly #originals: string;
	readonly #inUse = new Map<string, number>();
	readonly #cleanup: NodeJS.Timeout;

	constructor(db: DatabaseSync, dataDir: string) {
		this.#db = db;
		this.#originals = join(dataDir, "attachment-originals");
		if (mkdirSync(this.#originals, { recursive: true, mode: 0o700 })) syncDirectory(dataDir);
		db.exec(`
			PRAGMA secure_delete = ON;
			CREATE TABLE IF NOT EXISTS attachments (
				seq INTEGER PRIMARY KEY,
				id TEXT NOT NULL UNIQUE,
				request_id TEXT NOT NULL,
				name TEXT NOT NULL,
				format TEXT NOT NULL CHECK (format IN ('png', 'jpeg', 'webp', 'pdf', 'docx', 'xlsx', 'pptx', 'md')),
				size INTEGER NOT NULL CHECK (size > 0),
				original BLOB,
				sent INTEGER NOT NULL DEFAULT 0 CHECK (sent IN (0, 1)),
				created_at INTEGER NOT NULL
			) STRICT;
			CREATE INDEX IF NOT EXISTS attachments_by_request ON attachments (request_id, sent, seq);
			CREATE INDEX IF NOT EXISTS attachment_draft_age ON attachments (created_at) WHERE sent = 0;
		`);
		if (!db.prepare("SELECT 1 FROM pragma_table_info('attachments') WHERE name = 'file_digest'").get()) {
			db.exec("ALTER TABLE attachments ADD COLUMN file_digest TEXT");
		}
		this.#expireDrafts();
		const known = new Set(
			db
				.prepare("SELECT id FROM attachments WHERE file_digest IS NOT NULL")
				.all()
				.map(({ id }) => id),
		);
		// A crash between the filesystem operation and the SQLite commit can leave an unreferenced file.
		for (const id of readdirSync(this.#originals)) if (!known.has(id)) this.#discard(id);
		this.#cleanup = setInterval(() => this.#expireDrafts(), 60 * 60 * 1000).unref();
	}

	stage({ id, requestId, name, format, bytes }: Upload): "stored" | "conflict" | "limit" {
		const now = Date.now();
		if (this.#db.prepare("SELECT 1 FROM requests WHERE request_id = ?").get(requestId)) return "conflict";
		for (const expired of this.#db
			.prepare("SELECT id FROM attachments WHERE request_id = ? AND sent = 0 AND created_at < ?")
			.all(requestId, now - draftTtl) as { id: string }[])
			this.remove(expired.id, requestId);
		const digest = createHash("sha256").update(bytes).digest("hex");
		const duplicate = this.#db
			.prepare(`SELECT (file_digest = ? OR original = ?) AS same FROM attachments
			WHERE id = ? AND request_id = ? AND name = ? AND format = ? AND sent = 0`)
			.get(digest, bytes, id, requestId, name, format);
		if (duplicate?.same === 1) return "stored";
		if (this.#db.prepare("SELECT 1 FROM attachments WHERE id = ?").get(id)) return "conflict";
		const size = this.#db
			.prepare("SELECT COALESCE(SUM(size), 0) AS total FROM attachments WHERE request_id = ? AND sent = 0")
			.get(requestId);
		if (Number(size?.total) + bytes.length > attachmentLimit) return "limit";
		const directory = join(this.#originals, id);
		mkdirSync(directory, { mode: 0o700 });
		try {
			writeFileSync(join(directory, name), bytes, { flag: "wx", mode: 0o600, flush: true });
			syncDirectory(directory);
			syncDirectory(this.#originals);
			this.#db
				.prepare(`INSERT INTO attachments (id, request_id, name, format, size, file_digest, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?)`)
				.run(id, requestId, name, format, bytes.length, digest, now);
		} catch (error) {
			this.#discard(id);
			throw error;
		}
		return "stored";
	}

	/** Called inside the transaction that creates a resent request; clones intact originals independently (ADR 0022). */
	cloneForRequest(
		sourceRequestId: string,
		targetRequestId: string,
	): { kind: "cloned"; createdIds: string[] } | { kind: "deleted" } {
		const rows = this.#db
			.prepare(
				`SELECT id, name, format, size, original, file_digest AS digest FROM attachments
				WHERE request_id = ? AND sent = 1 ORDER BY seq`,
			)
			.all(sourceRequestId) as {
			id: string;
			name: string;
			format: AttachmentFormat;
			size: number;
			original: Uint8Array | null;
			digest: string | null;
		}[];
		if (!rows.length) return { kind: "cloned", createdIds: [] };
		if (rows.some((row) => row.original === null && row.digest === null)) return { kind: "deleted" };
		const createdIds: string[] = [];
		const now = Date.now();
		try {
			for (const row of rows) {
				const bytes =
					row.digest === null
						? (row.original as Uint8Array)
						: readFileSync(join(this.#originals, row.id, row.name));
				const digest = row.digest ?? createHash("sha256").update(bytes).digest("hex");
				const newId = randomUUID();
				const directory = join(this.#originals, newId);
				mkdirSync(directory, { mode: 0o700 });
				createdIds.push(newId);
				writeFileSync(join(directory, row.name), bytes, { flag: "wx", mode: 0o600, flush: true });
				syncDirectory(directory);
				this.#db
					.prepare(
						`INSERT INTO attachments (id, request_id, name, format, size, file_digest, sent, created_at)
						VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
					)
					.run(newId, targetRequestId, row.name, row.format, bytes.byteLength, digest, now);
			}
			syncDirectory(this.#originals);
			return { kind: "cloned", createdIds };
		} catch (error) {
			for (const id of createdIds) this.#discard(id);
			throw error;
		}
	}

	discardClones(ids: readonly string[]): void {
		for (const id of ids) this.#discard(id);
	}

	/** Called inside the transaction that adds the request to the queue. */
	commit(requestId: string, expected: string | undefined): boolean {
		const rows = this.#db
			.prepare("SELECT id, created_at FROM attachments WHERE sent = 0 AND request_id = ? ORDER BY id")
			.iterate(requestId);
		const cutoff = Date.now() - draftTtl;
		const hash = createHash("sha256");
		let hasFiles = false;
		for (const { id, created_at } of rows) {
			if (Number(created_at) < cutoff) return false;
			hasFiles = true;
			hash.update(`${id}\n`);
		}
		if ((hasFiles ? hash.digest("hex") : undefined) !== expected) return false;
		this.#db.prepare("UPDATE attachments SET sent = 1 WHERE request_id = ? AND sent = 0").run(requestId);
		return true;
	}

	hasStagedImages(requestId: string): boolean {
		return (
			this.#db
				.prepare(
					"SELECT 1 FROM attachments WHERE request_id = ? AND sent = 0 AND format IN ('png', 'jpeg', 'webp') LIMIT 1",
				)
				.get(requestId) !== undefined
		);
	}

	forRequest(requestId: string): Attachment[] {
		return (
			this.#db
				.prepare(`SELECT ${columns} FROM attachments WHERE request_id = ? AND sent = 1 ORDER BY seq`)
				.all(requestId) as Row[]
		).map(publicRow);
	}

	forRequests(requestIds: readonly string[]): Map<string, Attachment[]> {
		const grouped = new Map<string, Attachment[]>();
		if (!requestIds.length) return grouped;
		const placeholders = requestIds.map(() => "?").join(", ");
		const rows = this.#db
			.prepare(
				`SELECT request_id AS requestId, ${columns} FROM attachments WHERE sent = 1 AND request_id IN (${placeholders}) ORDER BY seq`,
			)
			.all(...requestIds) as (Row & { requestId: string })[];
		for (const { requestId, ...row } of rows) {
			const list = grouped.get(requestId);
			const item = publicRow(row);
			if (list) list.push(item);
			else grouped.set(requestId, [item]);
		}
		return grouped;
	}

	get inUse(): boolean {
		return this.#inUse.size > 0;
	}

	inHistory(): Attachment[] {
		return (
			this.#db.prepare(`SELECT ${columns} FROM attachments WHERE sent = 1 ORDER BY seq DESC`).all() as Row[]
		).map(publicRow);
	}

	info(id: string): Attachment | undefined {
		const row = this.#db.prepare(`SELECT ${columns} FROM attachments WHERE id = ? AND sent = 1`).get(id) as
			| Row
			| undefined;
		return row && publicRow(row);
	}

	open(id: string): AttachmentUse | undefined {
		const row = this.#db
			.prepare(`SELECT original, name, file_digest AS digest FROM attachments
			WHERE id = ? AND sent = 1 AND (original IS NOT NULL OR file_digest IS NOT NULL)`)
			.get(id) as { original: Uint8Array; digest: null } | { name: string; digest: string } | undefined;
		if (!row) return;
		// Distinct leases let downloads and requests overlap without releasing one another's hold.
		this.#inUse.set(id, (this.#inUse.get(id) ?? 0) + 1);
		let released = false;
		const path = row.digest === null ? undefined : join(this.#originals, id, row.name);
		return {
			path,
			read: () => (row.digest === null ? row.original : readFileSync(join(this.#originals, id, row.name))),
			release: () => {
				if (released) return;
				released = true;
				const count = this.#inUse.get(id) ?? 0;
				if (count <= 1) this.#inUse.delete(id);
				else this.#inUse.set(id, count - 1);
			},
		};
	}

	remove(id: string, draft: string | undefined): "removed" | "missing" | "busy" {
		if (draft) {
			const removed = this.#db
				.prepare("DELETE FROM attachments WHERE id = ? AND sent = 0 AND request_id = ?")
				.run(id, draft);
			if (removed.changes) this.#discard(id);
			return "removed";
		}
		if (this.#inUse.has(id)) return "busy";
		const outcome = this.#db
			.prepare("UPDATE attachments SET original = NULL, file_digest = NULL WHERE id = ? AND sent = 1")
			.run(id);
		if (outcome.changes) this.#discard(id);
		return outcome.changes ? "removed" : "missing";
	}

	close(): void {
		clearInterval(this.#cleanup);
	}

	#expireDrafts(): void {
		const expired = this.#db
			.prepare("DELETE FROM attachments WHERE sent = 0 AND created_at < ? RETURNING id")
			.all(Date.now() - draftTtl) as { id: string }[];
		for (const { id } of expired) this.#discard(id);
	}

	#discard(id: string): void {
		rmSync(join(this.#originals, id), { recursive: true, force: true });
	}
}

function syncDirectory(path: string): void {
	const fd = openSync(path, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function publicRow(row: Row): Attachment {
	return { ...row, deleted: row.deleted === 1 };
}
