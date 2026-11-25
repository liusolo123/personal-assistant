// Stores per-entry undo data and monotone memory revisions independently of Markdown layout.
import type { DatabaseSync } from "node:sqlite";
import type { MemoryKind } from "./memory-markdown.ts";

export type ChangeKind =
	| "remember"
	| "correct"
	| "learn"
	| "infer"
	| "confirm"
	| "forget"
	| "edit"
	| "undo"
	| "migrate";
export type Change = { revision: number; at: number; kind: ChangeKind; source: string | null; entries: number };
// `beforeKind` is the section the entry came from; undo puts the old text back there.
export type Undo = {
	revision: number;
	entryId: string;
	afterHash: string;
	beforeRaw: string | null;
	beforeKind: MemoryKind | null;
};
const retention = 30 * 24 * 60 * 60 * 1000;

export class MemoryLedger {
	readonly #db: DatabaseSync;

	constructor(db: DatabaseSync) {
		this.#db = db;
		db.exec(`
			PRAGMA journal_mode = DELETE;
			PRAGMA synchronous = FULL;
			PRAGMA secure_delete = ON;
			PRAGMA foreign_keys = ON;
			CREATE TABLE IF NOT EXISTS memory_commit (hash TEXT NOT NULL PRIMARY KEY) STRICT;
			CREATE TABLE IF NOT EXISTS memory_entry_versions (id TEXT PRIMARY KEY, revision INTEGER NOT NULL) STRICT;
		`);
		const { user_version: version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
		if (version === 0)
			db.exec(`
			BEGIN IMMEDIATE;
			CREATE TABLE IF NOT EXISTS memory_changes (
				revision INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, source TEXT, entries INTEGER NOT NULL
			) STRICT;
			ALTER TABLE memory_changes RENAME TO memory_legacy;
			CREATE TABLE memory_changes (
				revision INTEGER PRIMARY KEY, at INTEGER NOT NULL,
				kind TEXT NOT NULL CHECK (kind IN ('remember', 'correct', 'learn', 'infer', 'forget', 'edit', 'undo')),
				source TEXT, entries INTEGER NOT NULL
			) STRICT;
			INSERT INTO memory_changes SELECT revision, at, kind, source, entries FROM memory_legacy;
			DROP TABLE memory_legacy;
			CREATE TABLE memory_state (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, forgotten_at INTEGER) STRICT;
			INSERT INTO memory_state SELECT 1, COALESCE(MAX(revision), 0), MAX(CASE WHEN kind = 'forget' THEN at END) FROM memory_changes;
			CREATE TRIGGER advance_memory_state AFTER INSERT ON memory_changes BEGIN
				UPDATE memory_state SET revision = new.revision,
					forgotten_at = CASE WHEN new.kind = 'forget' THEN max(COALESCE(forgotten_at, new.at), new.at) ELSE forgotten_at END
				WHERE id = 1;
			END;
			CREATE TABLE memory_undo (
				revision INTEGER PRIMARY KEY REFERENCES memory_changes(revision) ON DELETE CASCADE,
				entry_id TEXT NOT NULL UNIQUE, after_hash TEXT NOT NULL, before_raw TEXT
			) STRICT;
			CREATE TABLE memory_topics (topic TEXT PRIMARY KEY, touched_at INTEGER NOT NULL) STRICT;
			PRAGMA user_version = 1;
			COMMIT;
		`);
		if (version < 2) migrateKinds(db);
	}

	state() {
		return this.#db.prepare("SELECT revision, forgotten_at AS forgottenAt FROM memory_state WHERE id = 1").get() as {
			revision: number;
			forgottenAt: number | null;
		};
	}

	entryVersions(): Map<string, number> {
		const rows = this.#db.prepare("SELECT id, revision FROM memory_entry_versions").all() as {
			id: string;
			revision: number;
		}[];
		return new Map(rows.map(({ id, revision }) => [id, revision]));
	}

	reviseEntries(removed: string[], changed: string[]): void {
		const revision = this.state().revision;
		const remove = this.#db.prepare("DELETE FROM memory_entry_versions WHERE id = ?");
		const update = this.#db.prepare("INSERT OR REPLACE INTO memory_entry_versions VALUES (?, ?)");
		for (const id of removed) remove.run(id);
		for (const id of changed) update.run(id, revision);
	}

	changes(): Change[] {
		return this.#db
			.prepare("SELECT revision, at, kind, source, entries FROM memory_changes ORDER BY revision DESC")
			.all() as Change[];
	}

	undoable(): Undo[] {
		return this.#db
			.prepare(
				"SELECT revision, entry_id AS entryId, after_hash AS afterHash, before_raw AS beforeRaw, before_kind AS beforeKind FROM memory_undo",
			)
			.all() as Undo[];
	}

	/** Points undo records at entries that a migration moved, keeping each record's revision. */
	remap(records: readonly Undo[]): void {
		const update = this.#db.prepare(
			"UPDATE memory_undo SET entry_id = ?, after_hash = ?, before_raw = ?, before_kind = ? WHERE revision = ?",
		);
		for (const { entryId, afterHash, beforeRaw, beforeKind, revision } of records)
			update.run(entryId, afterHash, beforeRaw, beforeKind, revision);
	}

	prune(now = Date.now()): void {
		this.#db.prepare("DELETE FROM memory_changes WHERE at <= ?").run(now - retention);
	}

	record(
		changes: readonly { kind: ChangeKind; entries: number }[],
		source: string | null,
		invalid: number[],
		undo?: Omit<Undo, "revision">,
	): void {
		const at = Date.now();
		this.prune(at);
		const insert = this.#db.prepare(
			"INSERT INTO memory_changes (revision, at, kind, source, entries) VALUES (?, ?, ?, ?, ?)",
		);
		for (const { kind, entries } of changes) insert.run(this.state().revision + 1, at, kind, source, entries);
		const revision = this.state().revision;
		const discard = this.#db.prepare("DELETE FROM memory_undo WHERE revision = ?");
		for (const revision of invalid) discard.run(revision);
		if (undo)
			this.#db
				.prepare("INSERT INTO memory_undo VALUES (?, ?, ?, ?, ?)")
				.run(revision, undo.entryId, undo.afterHash, undo.beforeRaw, undo.beforeKind);
	}
}

// SQLite cannot widen a CHECK constraint in place, so the change table is rebuilt with its trigger.
function migrateKinds(db: DatabaseSync): void {
	db.exec("PRAGMA foreign_keys = OFF");
	try {
		db.exec(`
			BEGIN IMMEDIATE;
			CREATE TABLE memory_changes_next (
				revision INTEGER PRIMARY KEY, at INTEGER NOT NULL,
				kind TEXT NOT NULL CHECK (kind IN ('remember', 'correct', 'learn', 'infer', 'confirm', 'forget', 'edit', 'undo', 'migrate')),
				source TEXT, entries INTEGER NOT NULL
			) STRICT;
			INSERT INTO memory_changes_next SELECT revision, at, kind, source, entries FROM memory_changes;
			DROP TABLE memory_changes;
			ALTER TABLE memory_changes_next RENAME TO memory_changes;
			CREATE TRIGGER advance_memory_state AFTER INSERT ON memory_changes BEGIN
				UPDATE memory_state SET revision = new.revision,
					forgotten_at = CASE WHEN new.kind = 'forget' THEN max(COALESCE(forgotten_at, new.at), new.at) ELSE forgotten_at END
				WHERE id = 1;
			END;
			ALTER TABLE memory_undo ADD COLUMN before_kind TEXT CHECK (before_kind IN ('statement', 'inference'));
			PRAGMA user_version = 2;
		`);
		if (db.prepare("PRAGMA foreign_key_check").all().length)
			throw new Error("memory change migration broke undo links");
		db.exec("COMMIT");
	} catch (error) {
		if (db.isTransaction) db.exec("ROLLBACK");
		throw error;
	} finally {
		db.exec("PRAGMA foreign_keys = ON");
	}
}
