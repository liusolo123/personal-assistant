// Opens the independent goal schema and migrates the previous ownership model atomically.
import type { DatabaseSync } from "node:sqlite";

const schema = `
	CREATE TABLE goals (
		id TEXT PRIMARY KEY, title TEXT NOT NULL, title_key TEXT NOT NULL, area TEXT,
		state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'ended'))
	) STRICT;
	CREATE UNIQUE INDEX active_goal_name ON goals(title_key) WHERE state = 'active';
	CREATE TABLE workouts (
		id TEXT PRIMARY KEY, day TEXT NOT NULL, time TEXT,
		activity TEXT NOT NULL CHECK (activity IN ('run', 'outdoor', 'treadmill', 'strength')), notes TEXT NOT NULL,
		revision INTEGER NOT NULL DEFAULT 1,
		legacy_excluded INTEGER NOT NULL DEFAULT 0 CHECK (legacy_excluded IN (0, 1))
	) STRICT;
	CREATE INDEX workout_day ON workouts(day, time);
	CREATE TABLE trackers (
		id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
		metric TEXT NOT NULL DEFAULT 'weekly_runs' CHECK (metric = 'weekly_runs'),
		rule TEXT NOT NULL CHECK (rule IN ('all', 'outdoor', 'treadmill')), revision INTEGER NOT NULL DEFAULT 1,
		legacy_scope INTEGER NOT NULL DEFAULT 0 CHECK (legacy_scope IN (0, 1))
	) STRICT;
	CREATE TABLE goal_trackers (
		goal_id TEXT NOT NULL REFERENCES goals(id), tracker_id TEXT NOT NULL REFERENCES trackers(id),
		PRIMARY KEY (goal_id, tracker_id)
	) STRICT;
	CREATE TABLE goal_workouts (
		goal_id TEXT NOT NULL REFERENCES goals(id), workout_id TEXT NOT NULL REFERENCES workouts(id),
		PRIMARY KEY (goal_id, workout_id)
	) STRICT;
	CREATE TABLE IF NOT EXISTS goal_materials (
		seq INTEGER PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id), text TEXT NOT NULL,
		UNIQUE (goal_id, text)
	) STRICT;
	CREATE TABLE IF NOT EXISTS tracker_pauses (
		tracker_id TEXT NOT NULL REFERENCES trackers(id), starts TEXT NOT NULL, ends TEXT,
		PRIMARY KEY (tracker_id, starts), CHECK (ends IS NULL OR starts < ends)
	) STRICT;
	CREATE UNIQUE INDEX IF NOT EXISTS open_pause ON tracker_pauses(tracker_id) WHERE ends IS NULL;
	CREATE TABLE IF NOT EXISTS tracker_proposals (
		id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, request_id TEXT NOT NULL, tracker_id TEXT REFERENCES trackers(id),
		revision INTEGER, name TEXT NOT NULL, rule TEXT NOT NULL CHECK (rule IN ('all', 'outdoor', 'treadmill')),
		state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'accepted', 'declined', 'stale')),
		legacy_scope INTEGER NOT NULL DEFAULT 0 CHECK (legacy_scope IN (0, 1)), UNIQUE (thread_id, request_id)
	) STRICT;
`;

export function prepareGoalSchema(db: DatabaseSync): void {
	db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON");
	const version = db.prepare("PRAGMA user_version").get()?.user_version;
	if (version === 1) return;
	if (version !== 0) throw new Error(`Unsupported goals database version: ${version}`);
	const legacy = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'goals'").get();

	// The child tables retain their foreign keys while the tables they reference are rebuilt.
	db.exec("PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE");
	try {
		if (legacy) {
			if (!db.prepare("SELECT 1 FROM pragma_table_info('workouts') WHERE name = 'revision'").get()) {
				db.exec("ALTER TABLE workouts ADD COLUMN revision INTEGER NOT NULL DEFAULT 1");
			}
			db.exec(`
				CREATE TEMP TABLE old_goals AS SELECT * FROM goals ORDER BY rowid;
				CREATE TEMP TABLE old_workouts AS SELECT * FROM workouts ORDER BY rowid;
				CREATE TEMP TABLE old_trackers AS SELECT * FROM trackers ORDER BY rowid;
				DROP TABLE workouts;
				DROP TABLE trackers;
				DROP TABLE goals;
				ALTER TABLE tracker_proposals ADD COLUMN legacy_scope INTEGER NOT NULL DEFAULT 0 CHECK (legacy_scope IN (0, 1));
				UPDATE tracker_proposals SET legacy_scope = 1;
			`);
		}
		db.exec(schema);
		if (legacy) {
			db.exec(`
				INSERT INTO goals (id, title, title_key, area)
				SELECT id, area, area_key, area FROM old_goals ORDER BY rowid;
				INSERT INTO workouts (id, day, time, activity, notes, revision, legacy_excluded)
				SELECT w.id, w.day, w.time, w.activity, w.notes, w.revision, g.area_key != '运动'
				FROM old_workouts w JOIN old_goals g ON w.goal_id = g.id ORDER BY w.rowid;
				INSERT INTO trackers (id, name, name_key, rule, revision, legacy_scope)
				SELECT id, name, name_key, rule, revision, 1 FROM old_trackers ORDER BY rowid;
				INSERT INTO goal_workouts SELECT goal_id, id FROM old_workouts;
				INSERT INTO goal_trackers SELECT goal_id, id FROM old_trackers;
				DROP TABLE old_goals;
				DROP TABLE old_workouts;
				DROP TABLE old_trackers;
			`);
		}
		if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("Invalid references in goals database");
		db.exec("PRAGMA user_version = 1; COMMIT");
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	} finally {
		db.exec("PRAGMA foreign_keys = ON");
	}
}
