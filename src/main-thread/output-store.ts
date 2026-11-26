// Owns a conversation's private assistant output files and their queue metadata.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
	deduplicateOutputFilename,
	maxOutputsPerRequest,
	type OutputFile,
	type OutputFormat,
} from "./output-formats.ts";

export type OutputFileUse = { read: () => Uint8Array; release: () => void };
type CreateOutputInput = { requestId: string; name: string; format: OutputFormat; bytes: Buffer };
type Row = Omit<OutputFile, "deleted"> & { deleted: 0 | 1 };

const columns = "id, name, format, size, (file_digest IS NULL) AS deleted";

export class OutputStore {
	readonly #db: DatabaseSync;
	readonly #originals: string;
	readonly #inUse = new Map<string, number>();

	constructor(db: DatabaseSync, dataDir: string) {
		this.#db = db;
		this.#originals = join(dataDir, "output-files");
		if (mkdirSync(this.#originals, { recursive: true, mode: 0o700 })) syncDirectory(dataDir);
		db.exec(`
			CREATE TABLE IF NOT EXISTS output_files (
				seq INTEGER PRIMARY KEY,
				id TEXT NOT NULL UNIQUE,
				request_id TEXT NOT NULL REFERENCES requests(request_id),
				name TEXT NOT NULL,
				format TEXT NOT NULL CHECK (format IN ('md', 'html', 'pdf')),
				size INTEGER NOT NULL CHECK (size > 0),
				file_digest TEXT,
				created_at INTEGER NOT NULL
			) STRICT;
			CREATE INDEX IF NOT EXISTS output_files_by_request ON output_files (request_id, seq);
		`);
		const known = new Set(
			db
				.prepare("SELECT id FROM output_files WHERE file_digest IS NOT NULL")
				.all()
				.map(({ id }) => id),
		);
		for (const id of readdirSync(this.#originals)) if (!known.has(id)) this.#discard(id);
	}

	create({
		requestId,
		name,
		format,
		bytes,
	}: CreateOutputInput): { kind: "created"; file: OutputFile } | { kind: "limit" } {
		const existing = this.#db
			.prepare("SELECT name FROM output_files WHERE request_id = ? ORDER BY seq")
			.all(requestId) as { name: string }[];
		if (existing.length >= maxOutputsPerRequest) return { kind: "limit" };
		const finalName = deduplicateOutputFilename(
			name,
			existing.map((row) => row.name),
		);
		const id = randomUUID();
		const digest = createHash("sha256").update(bytes).digest("hex");
		const now = Date.now();
		const directory = join(this.#originals, id);
		mkdirSync(directory, { mode: 0o700 });
		try {
			writeFileSync(join(directory, finalName), bytes, { flag: "wx", mode: 0o600, flush: true });
			syncDirectory(directory);
			syncDirectory(this.#originals);
			this.#db
				.prepare(
					`INSERT INTO output_files (id, request_id, name, format, size, file_digest, created_at)
					VALUES (?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(id, requestId, finalName, format, bytes.byteLength, digest, now);
		} catch (error) {
			this.#discard(id);
			throw error;
		}
		return { kind: "created", file: { id, name: finalName, format, size: bytes.byteLength, deleted: false } };
	}

	forRequest(requestId: string): OutputFile[] {
		return (
			this.#db
				.prepare(`SELECT ${columns} FROM output_files WHERE request_id = ? ORDER BY seq`)
				.all(requestId) as Row[]
		).map(publicRow);
	}

	forRequests(requestIds: readonly string[]): Map<string, OutputFile[]> {
		const grouped = new Map<string, OutputFile[]>();
		if (!requestIds.length) return grouped;
		const placeholders = requestIds.map(() => "?").join(", ");
		const rows = this.#db
			.prepare(
				`SELECT request_id AS requestId, ${columns} FROM output_files WHERE request_id IN (${placeholders}) ORDER BY seq`,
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

	info(id: string): OutputFile | undefined {
		const row = this.#db.prepare(`SELECT ${columns} FROM output_files WHERE id = ?`).get(id) as Row | undefined;
		return row && publicRow(row);
	}

	open(id: string): OutputFileUse | undefined {
		const row = this.#db.prepare("SELECT name FROM output_files WHERE id = ? AND file_digest IS NOT NULL").get(id) as
			| { name: string }
			| undefined;
		if (!row) return;
		this.#inUse.set(id, (this.#inUse.get(id) ?? 0) + 1);
		let released = false;
		const filePath = join(this.#originals, id, row.name);
		return {
			read: () => readFileSync(filePath),
			release: () => {
				if (released) return;
				released = true;
				const count = this.#inUse.get(id) ?? 0;
				if (count <= 1) this.#inUse.delete(id);
				else this.#inUse.set(id, count - 1);
			},
		};
	}

	remove(id: string): "removed" | "missing" | "busy" {
		if (this.#inUse.has(id)) return "busy";
		const outcome = this.#db
			.prepare("UPDATE output_files SET file_digest = NULL WHERE id = ? AND file_digest IS NOT NULL")
			.run(id);
		if (outcome.changes) {
			this.#discard(id);
			return "removed";
		}
		return "missing";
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

function publicRow(row: Row): OutputFile {
	return { ...row, deleted: row.deleted === 1 };
}
