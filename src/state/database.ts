// Opens the SQLite state database and applies the schema; a missing file is created, a broken one fails loudly.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA_VERSION = 5;

/**
 * Opens `state.db` in `dataDir` and creates the schema when needed. Failures are rethrown with the database path
 * because the default SQLite errors do not say which file the gateway was using.
 */
export function openDatabase(dataDir: string): DatabaseSync {
	const path = join(dataDir, "state.db");
	try {
		mkdirSync(dataDir, { recursive: true });
		const database = new DatabaseSync(path);
		database.exec("PRAGMA journal_mode = WAL");
		database.exec("PRAGMA foreign_keys = ON");
		migrate(database);
		return database;
	} catch (error) {
		throw new Error(`cannot open the assistant state database at ${path}: ${reasonOf(error)}`);
	}
}

function migrate(database: DatabaseSync): void {
	const version = database.prepare("PRAGMA user_version").get() as { user_version: number } | undefined;
	if ((version?.user_version ?? 0) >= SCHEMA_VERSION) return;
	database.exec(`
		CREATE TABLE IF NOT EXISTS threads (
			id TEXT PRIMARY KEY,
			kind TEXT NOT NULL,
			title TEXT NOT NULL,
			subtitle TEXT NOT NULL DEFAULT '',
			position INTEGER NOT NULL,
			created_at INTEGER NOT NULL
		);

		CREATE TABLE IF NOT EXISTS messages (
			seq INTEGER PRIMARY KEY AUTOINCREMENT,
			id TEXT NOT NULL UNIQUE,
			thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
			role TEXT NOT NULL,
			kind TEXT NOT NULL,
			text TEXT NOT NULL,
			created_at INTEGER NOT NULL
		);

		CREATE INDEX IF NOT EXISTS messages_by_thread ON messages(thread_id, seq);

		CREATE TABLE IF NOT EXISTS goals (
			id TEXT PRIMARY KEY,
			thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
			title TEXT NOT NULL,
			week_label TEXT NOT NULL,
			status TEXT NOT NULL,
			progress INTEGER NOT NULL,
			delta_label TEXT NOT NULL,
			next_check TEXT NOT NULL,
			plan TEXT NOT NULL
		);

		CREATE INDEX IF NOT EXISTS goals_by_thread ON goals(thread_id);

		CREATE TABLE IF NOT EXISTS attachments (
			id TEXT PRIMARY KEY,
			message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
			filename TEXT NOT NULL,
			mime TEXT NOT NULL,
			size INTEGER NOT NULL,
			path TEXT NOT NULL,
			created_at INTEGER NOT NULL
		);

		CREATE INDEX IF NOT EXISTS attachments_by_message ON attachments(message_id);

		CREATE TABLE IF NOT EXISTS tasks (
			id TEXT PRIMARY KEY,
			thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
			title TEXT NOT NULL,
			status TEXT NOT NULL,
			worker_label TEXT NOT NULL,
			created_at INTEGER NOT NULL
		);

		CREATE TABLE IF NOT EXISTS task_steps (
			id TEXT PRIMARY KEY,
			task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
			position INTEGER NOT NULL,
			title TEXT NOT NULL,
			state TEXT NOT NULL
		);

		CREATE INDEX IF NOT EXISTS tasks_by_thread ON tasks(thread_id);
		CREATE INDEX IF NOT EXISTS task_steps_by_task ON task_steps(task_id, position);

		CREATE TABLE IF NOT EXISTS approvals (
			id TEXT PRIMARY KEY,
			task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
			thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
			title TEXT NOT NULL,
			scope TEXT NOT NULL,
			status TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			resolved_at INTEGER
		);

		CREATE INDEX IF NOT EXISTS approvals_by_task ON approvals(task_id);
	`);
	database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}

/** The message of an unknown thrown value. */
export function reasonOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
