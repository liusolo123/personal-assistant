// Opens the independent goal schema and migrates previous versions atomically.
import type { DatabaseSync } from "node:sqlite";

const schemaV2 = `
	CREATE TABLE goals (
		id TEXT PRIMARY KEY, title TEXT NOT NULL, title_key TEXT NOT NULL, area TEXT,
		state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'ended'))
	) STRICT;
	CREATE UNIQUE INDEX active_goal_name ON goals(title_key) WHERE state = 'active';
	CREATE TABLE workouts (
		id TEXT PRIMARY KEY, day TEXT NOT NULL, time TEXT,
		activity TEXT NOT NULL CHECK (length(trim(activity)) > 0 AND length(activity) <= 40),
		value REAL,
		unit TEXT,
		notes TEXT NOT NULL,
		revision INTEGER NOT NULL DEFAULT 1,
		legacy_excluded INTEGER NOT NULL DEFAULT 0 CHECK (legacy_excluded IN (0, 1))
	) STRICT;
	CREATE INDEX workout_day ON workouts(day, time);
	CREATE TABLE trackers (
		id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
		metric TEXT NOT NULL DEFAULT 'weekly_count' CHECK (metric IN ('weekly_count', 'weekly_sum', 'value_trend')),
		rule TEXT CHECK (rule IS NULL OR rule IN ('all', 'outdoor', 'treadmill')),
		categories TEXT NOT NULL,
		unit TEXT,
		revision INTEGER NOT NULL DEFAULT 1,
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
		revision INTEGER, name TEXT NOT NULL,
		metric TEXT NOT NULL DEFAULT 'weekly_count' CHECK (metric IN ('weekly_count', 'weekly_sum', 'value_trend')),
		rule TEXT CHECK (rule IS NULL OR rule IN ('all', 'outdoor', 'treadmill')),
		categories TEXT NOT NULL,
		unit TEXT,
		state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'accepted', 'declined', 'stale')),
		legacy_scope INTEGER NOT NULL DEFAULT 0 CHECK (legacy_scope IN (0, 1)), UNIQUE (thread_id, request_id)
	) STRICT;
`;

const ruleToCategoriesSql = `
	CASE rule
		WHEN 'outdoor' THEN '["outdoor"]'
		WHEN 'treadmill' THEN '["treadmill"]'
		ELSE '["run","outdoor","treadmill"]'
	END
`;

export function prepareGoalSchema(db: DatabaseSync): void {
	db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON");
	const version = db.prepare("PRAGMA user_version").get()?.user_version;
	if (version === 2) return;
	if (version !== 0 && version !== 1) throw new Error(`Unsupported goals database version: ${version}`);

	if (version === 1) {
		migrateV1ToV2(db);
		return;
	}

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
				CREATE TEMP TABLE old_proposals AS SELECT * FROM tracker_proposals ORDER BY rowid;
				DROP TABLE workouts;
				DROP TABLE trackers;
				DROP TABLE goals;
				DROP TABLE tracker_proposals;
			`);
		}
		db.exec(schemaV2);
		if (legacy) {
			db.exec(`
				INSERT INTO goals (id, title, title_key, area)
				SELECT id, area, area_key, area FROM old_goals ORDER BY rowid;
				INSERT INTO workouts (id, day, time, activity, value, unit, notes, revision, legacy_excluded)
				SELECT w.id, w.day, w.time, w.activity, NULL, NULL, w.notes, w.revision, g.area_key != '运动'
				FROM old_workouts w JOIN old_goals g ON w.goal_id = g.id ORDER BY w.rowid;
				INSERT INTO trackers (id, name, name_key, metric, rule, categories, unit, revision, legacy_scope)
				SELECT id, name, name_key, 'weekly_count', rule, ${ruleToCategoriesSql}, NULL, revision, 1
				FROM old_trackers ORDER BY rowid;
				INSERT INTO tracker_proposals (id, thread_id, request_id, tracker_id, revision, name, metric, rule, categories, unit, state, legacy_scope)
				SELECT id, thread_id, request_id, tracker_id, revision, name, 'weekly_count', rule, ${ruleToCategoriesSql}, NULL, state, 1
				FROM old_proposals ORDER BY rowid;
				INSERT INTO goal_workouts SELECT goal_id, id FROM old_workouts;
				INSERT INTO goal_trackers SELECT goal_id, id FROM old_trackers;
				DROP TABLE old_goals;
				DROP TABLE old_workouts;
				DROP TABLE old_trackers;
				DROP TABLE old_proposals;
			`);
		}
		if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("Invalid references in goals database");
		db.exec("PRAGMA user_version = 2; COMMIT");
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	} finally {
		db.exec("PRAGMA foreign_keys = ON");
	}
}

function migrateV1ToV2(db: DatabaseSync): void {
	db.exec("PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE");
	try {
		db.exec(`
			CREATE TEMP TABLE old_workouts AS SELECT * FROM workouts ORDER BY rowid;
			CREATE TEMP TABLE old_trackers AS SELECT * FROM trackers ORDER BY rowid;
			CREATE TEMP TABLE old_proposals AS SELECT * FROM tracker_proposals ORDER BY rowid;
			DROP TABLE workouts;
			DROP TABLE trackers;
			DROP TABLE tracker_proposals;
			CREATE TABLE workouts (
				id TEXT PRIMARY KEY, day TEXT NOT NULL, time TEXT,
				activity TEXT NOT NULL CHECK (length(trim(activity)) > 0 AND length(activity) <= 40),
				value REAL,
				unit TEXT,
				notes TEXT NOT NULL,
				revision INTEGER NOT NULL DEFAULT 1,
				legacy_excluded INTEGER NOT NULL DEFAULT 0 CHECK (legacy_excluded IN (0, 1))
			) STRICT;
			CREATE INDEX workout_day ON workouts(day, time);
			CREATE TABLE trackers (
				id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
				metric TEXT NOT NULL DEFAULT 'weekly_count' CHECK (metric IN ('weekly_count', 'weekly_sum', 'value_trend')),
				rule TEXT CHECK (rule IS NULL OR rule IN ('all', 'outdoor', 'treadmill')),
				categories TEXT NOT NULL,
				unit TEXT,
				revision INTEGER NOT NULL DEFAULT 1,
				legacy_scope INTEGER NOT NULL DEFAULT 0 CHECK (legacy_scope IN (0, 1))
			) STRICT;
			CREATE TABLE tracker_proposals (
				id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, request_id TEXT NOT NULL, tracker_id TEXT REFERENCES trackers(id),
				revision INTEGER, name TEXT NOT NULL,
				metric TEXT NOT NULL DEFAULT 'weekly_count' CHECK (metric IN ('weekly_count', 'weekly_sum', 'value_trend')),
				rule TEXT CHECK (rule IS NULL OR rule IN ('all', 'outdoor', 'treadmill')),
				categories TEXT NOT NULL,
				unit TEXT,
				state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'accepted', 'declined', 'stale')),
				legacy_scope INTEGER NOT NULL DEFAULT 0 CHECK (legacy_scope IN (0, 1)), UNIQUE (thread_id, request_id)
			) STRICT;
			INSERT INTO workouts (id, day, time, activity, value, unit, notes, revision, legacy_excluded)
			SELECT id, day, time, activity, NULL, NULL, notes, revision, legacy_excluded
			FROM old_workouts ORDER BY rowid;
			INSERT INTO trackers (id, name, name_key, metric, rule, categories, unit, revision, legacy_scope)
			SELECT id, name, name_key, 'weekly_count', rule, ${ruleToCategoriesSql}, NULL, revision, legacy_scope
			FROM old_trackers ORDER BY rowid;
			INSERT INTO tracker_proposals (id, thread_id, request_id, tracker_id, revision, name, metric, rule, categories, unit, state, legacy_scope)
			SELECT id, thread_id, request_id, tracker_id, revision, name, 'weekly_count', rule, ${ruleToCategoriesSql}, NULL, state, legacy_scope
			FROM old_proposals ORDER BY rowid;
			DROP TABLE old_workouts;
			DROP TABLE old_trackers;
			DROP TABLE old_proposals;
		`);
		if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("Invalid references in goals database");
		db.exec("PRAGMA user_version = 2; COMMIT");
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	} finally {
		db.exec("PRAGMA foreign_keys = ON");
	}
}
