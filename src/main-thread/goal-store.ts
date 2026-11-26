// Stores shared goals, generalized fact records, tracker rules and their confirmation state.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { deriveRunRule, runRuleCategories, sameCategories } from "./goal-actions.ts";
import { GoalCalendar, mondayOf, shiftDay } from "./goal-calendar.ts";
import { prepareGoalSchema } from "./goal-schema.ts";

export const ruleLabels = { all: "所有跑步", outdoor: "只算户外跑", treadmill: "只算跑步机" } as const;
export type RunRule = keyof typeof ruleLabels;
export const activityLabels = { run: "跑步", outdoor: "户外跑", treadmill: "跑步机", strength: "力量训练" } as const;
export type BuiltinActivity = keyof typeof activityLabels;
export type Activity = string;
export type TrackerMetric = "weekly_count" | "weekly_sum" | "value_trend";
export type TrendDirection = "increasing" | "decreasing" | "mixed" | "insufficient";
export type TrendPoint = {
	id: string;
	day: string;
	time: string | null;
	value: number;
	unit: string;
	notes: string;
};
export type TrendSummary = {
	latest: TrendPoint | null;
	points: TrendPoint[];
	direction: TrendDirection;
};
export type TrackerSpec = {
	metric: TrackerMetric;
	categories: string[];
	unit: string | null;
};

type Goal = { id: string; title: string; area: string | null; state: "active" | "ended" };
export type WorkoutFact = {
	day: string;
	time: string | null;
	activity: Activity;
	value?: number | null;
	unit?: string | null;
	notes: string;
};
export type Workout = {
	id: string;
	day: string;
	time: string | null;
	activity: Activity;
	value: number | null;
	unit: string | null;
	notes: string;
	revision: number;
};
type WorkoutMatch = { status: "duplicate" | "ambiguous"; record: Workout };
type TrackerRow = {
	id: string;
	name: string;
	metric: TrackerMetric;
	rule: RunRule | null;
	categories: string;
	unit: string | null;
	revision: number;
	legacyScope: 0 | 1;
};
export type Tracker = {
	id: string;
	name: string;
	metric: TrackerMetric;
	rule: RunRule | null;
	categories: string[];
	unit: string | null;
	revision: number;
	legacyScope: 0 | 1;
};
export type GoalReference = { kind: "tracker" | "record"; id: string };
type Pause = { starts: string; ends: string | null };
type TrackerChange = {
	name: string;
	metric: TrackerMetric;
	categories: string[];
	unit: string | null;
	trackerId?: string;
};
type ProposalRow = {
	id: string;
	requestId: string;
	trackerId: string | null;
	revision: number | null;
	name: string;
	metric: TrackerMetric;
	rule: RunRule | null;
	categories: string;
	unit: string | null;
	legacyScope: 0 | 1;
	state: "pending" | "accepted" | "declined" | "stale";
};
export type Proposal = Omit<ProposalRow, "categories"> & { categories: string[] };

const workoutColumns = "id, day, time, activity, value, unit, notes, revision";
const trackerColumns = "id, name, metric, rule, categories, unit, revision, legacy_scope AS legacyScope";
const proposalColumns =
	"id, request_id AS requestId, tracker_id AS trackerId, revision, name, metric, rule, categories, unit, state, legacy_scope AS legacyScope";

export function categoryLabel(category: string): string {
	return Object.hasOwn(activityLabels, category) ? activityLabels[category as BuiltinActivity] : category;
}

export function trackerRuleLabel(tracker: Pick<Tracker, "metric" | "rule" | "categories" | "unit">): string {
	if (tracker.rule) return ruleLabels[tracker.rule];
	const cats = tracker.categories.map(categoryLabel).join(" / ");
	if (tracker.metric === "weekly_count") return `每周计次（${cats}）`;
	if (tracker.metric === "weekly_sum") return `每周累计（${cats}${tracker.unit ? ` · ${tracker.unit}` : ""}）`;
	return `数值趋势（${cats}${tracker.unit ? ` · ${tracker.unit}` : ""}）`;
}

export class GoalStore {
	readonly calendar: GoalCalendar;
	readonly #db: DatabaseSync;
	readonly #now: () => number;

	constructor(dataDir: string, timeZone: string, now = Date.now) {
		this.calendar = new GoalCalendar(timeZone);
		this.#now = now;
		this.#db = new DatabaseSync(join(dataDir, "goals.db"));
		try {
			prepareGoalSchema(this.#db);
		} catch (error) {
			this.#db.close();
			throw error;
		}
	}

	close(): void {
		this.#db.close();
	}

	get today(): string {
		return this.calendar.day(this.#now());
	}

	createGoal(title: string, area: string | null) {
		const prior = this.#activeGoalNamed(title);
		if (prior) return { status: "unchanged" as const, goal: prior };
		const goal: Goal = { id: randomUUID(), title, area, state: "active" };
		this.#db
			.prepare("INSERT INTO goals (id, title, title_key, area) VALUES (?, ?, ?, ?)")
			.run(goal.id, title, key(title), area);
		return { status: "saved" as const, goal };
	}

	#activeGoalNamed(title: string): Goal | undefined {
		return this.#db
			.prepare("SELECT id, title, area, state FROM goals WHERE title_key = ? AND state = 'active'")
			.get(key(title)) as Goal | undefined;
	}

	goalById(id: string): Goal | undefined {
		return this.#db.prepare("SELECT id, title, area, state FROM goals WHERE id = ?").get(id) as Goal | undefined;
	}

	editGoal(id: string, title: string, area: string | null): "saved" | "unchanged" | "missing" | "conflict" {
		const goal = this.goalById(id);
		if (!goal) return "missing";
		if (goal.title === title && goal.area === area) return "unchanged";
		const named = this.#activeGoalNamed(title);
		if (named && named.id !== id) return "conflict";
		this.#db
			.prepare("UPDATE goals SET title = ?, title_key = ?, area = ? WHERE id = ?")
			.run(title, key(title), area, id);
		return "saved";
	}

	goals(): Goal[] {
		return this.#db.prepare("SELECT id, title, area, state FROM goals ORDER BY state, rowid").all() as Goal[];
	}

	categories(): string[] {
		const set = new Set<string>(Object.keys(activityLabels));
		const rows = this.#db.prepare("SELECT DISTINCT activity FROM workouts ORDER BY activity").all() as {
			activity: string;
		}[];
		for (const row of rows) set.add(row.activity);
		for (const tracker of this.trackers()) {
			for (const cat of tracker.categories) set.add(cat);
		}
		return [...set];
	}

	setGoalState(id: string, state: Goal["state"]): "saved" | "unchanged" | "missing" | "conflict" {
		const goal = this.goalById(id);
		if (!goal) return "missing";
		if (goal.state === state) return "unchanged";
		if (state === "active" && this.#activeGoalNamed(goal.title)) return "conflict";
		this.#db.prepare("UPDATE goals SET state = ? WHERE id = ?").run(state, id);
		return "saved";
	}

	setReference(goalId: string, target: GoalReference, action: "link" | "unlink") {
		if (!this.goalById(goalId)) return "missing_goal";
		if (!(target.kind === "tracker" ? this.tracker(target.id) : this.workout(target.id))) return "missing_target";
		const [table, column] =
			target.kind === "tracker" ? ["goal_trackers", "tracker_id"] : ["goal_workouts", "workout_id"];
		const result =
			action === "link"
				? this.#db.prepare(`INSERT INTO ${table} VALUES (?, ?) ON CONFLICT DO NOTHING`).run(goalId, target.id)
				: this.#db.prepare(`DELETE FROM ${table} WHERE goal_id = ? AND ${column} = ?`).run(goalId, target.id);
		return result.changes ? "saved" : "unchanged";
	}

	materials(goalId: string, limit = -1, offset = 0) {
		return this.#db
			.prepare("SELECT seq AS id, text FROM goal_materials WHERE goal_id = ? ORDER BY seq DESC LIMIT ? OFFSET ?")
			.all(goalId, limit, offset) as { id: number; text: string }[];
	}

	saveMaterial(goalId: string, text: string): "saved" | "exists" | "missing" {
		if (!this.goalById(goalId)) return "missing";
		const result = this.#db
			.prepare("INSERT INTO goal_materials (goal_id, text) VALUES (?, ?) ON CONFLICT DO NOTHING")
			.run(goalId, text);
		return result.changes ? "saved" : "exists";
	}

	deleteMaterial(goalId: string, seq: number): "deleted" | "missing_goal" | "missing_material" {
		if (!this.goalById(goalId)) return "missing_goal";
		const result = this.#db.prepare("DELETE FROM goal_materials WHERE goal_id = ? AND seq = ?").run(goalId, seq);
		return result.changes ? "deleted" : "missing_material";
	}

	workout(id: string): Workout | undefined {
		return this.#db.prepare(`SELECT ${workoutColumns} FROM workouts WHERE id = ?`).get(id) as Workout | undefined;
	}

	record(input: WorkoutFact): { status: "saved"; record: Workout } | WorkoutMatch {
		const normalized: Workout = {
			id: randomUUID(),
			day: input.day,
			time: input.time,
			activity: input.activity,
			value: input.value ?? null,
			unit: input.unit ?? null,
			notes: input.notes,
			revision: 1,
		};
		const match = this.#matchWorkout(normalized);
		if (match) return match;
		this.#db
			.prepare("INSERT INTO workouts (id, day, time, activity, value, unit, notes) VALUES (?, ?, ?, ?, ?, ?, ?)")
			.run(
				normalized.id,
				normalized.day,
				normalized.time,
				normalized.activity,
				normalized.value,
				normalized.unit,
				normalized.notes,
			);
		return { status: "saved", record: normalized };
	}

	correctWorkout(
		current: Workout,
		input: WorkoutFact,
	): { status: "saved" | "unchanged" | "conflict"; record: Workout } | WorkoutMatch {
		const value = input.value === undefined ? current.value : input.value;
		const unit = input.unit === undefined ? current.unit : input.unit;
		const next: Workout = {
			id: current.id,
			day: input.day,
			time: input.time,
			activity: input.activity,
			value,
			unit,
			notes: input.notes,
			revision: current.revision + 1,
		};
		if (current.day === next.day && current.time === next.time && current.activity === next.activity) {
			if (current.notes === next.notes && current.value === next.value && current.unit === next.unit)
				return { status: "unchanged", record: current };
		} else {
			const match = this.#matchWorkout(next, current.id);
			if (match) return match;
		}
		const update = this.#db
			.prepare(`UPDATE workouts SET day = ?, time = ?, activity = ?, value = ?, unit = ?, notes = ?, revision = revision + 1
			WHERE id = ? AND revision = ?`)
			.run(next.day, next.time, next.activity, next.value, next.unit, next.notes, current.id, current.revision);
		return update.changes
			? { status: "saved", record: next }
			: { status: "conflict", record: this.workout(current.id) ?? current };
	}

	deleteWorkout(id: string): "deleted" | "missing" {
		if (!this.workout(id)) return "missing";
		this.#db.exec("BEGIN");
		try {
			this.#db.prepare("DELETE FROM goal_workouts WHERE workout_id = ?").run(id);
			const result = this.#db.prepare("DELETE FROM workouts WHERE id = ?").run(id);
			this.#db.exec("COMMIT");
			return result.changes ? "deleted" : "missing";
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
	}

	#matchWorkout(
		input: Pick<Workout, "day" | "time" | "activity" | "value" | "unit" | "notes">,
		excludedId = "",
	): WorkoutMatch | undefined {
		const sameDay = this.#db
			.prepare(`SELECT ${workoutColumns} FROM workouts WHERE day = ? AND id != ? ORDER BY rowid`)
			.all(input.day, excludedId) as Workout[];
		let ambiguous: Workout | undefined;
		for (const prior of sameDay) {
			const couldMatch =
				prior.activity === input.activity ||
				(isRunCategory(prior.activity) &&
					isRunCategory(input.activity) &&
					(prior.activity === "run" || input.activity === "run"));
			if (!couldMatch) continue;
			if (input.time !== null && input.time === prior.time) return { status: "duplicate", record: prior };
			if (input.time === null || prior.time === null) {
				if (
					input.time === prior.time &&
					input.activity === prior.activity &&
					input.value === prior.value &&
					input.unit === prior.unit &&
					input.notes === prior.notes
				)
					return { status: "duplicate", record: prior };
				ambiguous ??= prior;
			}
		}
		return ambiguous && { status: "ambiguous", record: ambiguous };
	}

	count(day: string, rule: RunRule, goalId?: string) {
		return this.statistics(day, "weekly_count", runRuleCategories(rule), null, goalId);
	}

	statistics(day: string, metric: TrackerMetric, categories: readonly string[], unit: string | null, goalId?: string) {
		const start = mondayOf(day);
		const end = shiftDay(start, 6);
		if (metric === "value_trend") {
			const rows = this.#matchingWorkouts(categories, unit, undefined, day, false, goalId);
			const trend = computeTrend(rows);
			return { start, end, count: rows.length, sum: null as number | null, trend };
		}
		const rows = this.workouts(start, end, -1, 0, goalId).filter((row) => categories.includes(row.activity));
		if (metric === "weekly_sum") {
			const valued = rows.filter((row) => row.value !== null && (unit === null || row.unit === unit));
			const sum = roundValue(valued.reduce((acc, row) => acc + (row.value ?? 0), 0));
			return { start, end, count: valued.length, sum, trend: undefined as TrendSummary | undefined };
		}
		return {
			start,
			end,
			count: rows.length,
			sum: null as number | null,
			trend: undefined as TrendSummary | undefined,
		};
	}

	trackerWeek(id: string, day: string) {
		const tracker = this.tracker(id);
		if (!tracker) return;
		const { start, end, through } = this.#week(day);
		return { start, end, ...this.#trackerView(tracker, start, through) };
	}

	trackerNamed(name: string): Tracker | undefined {
		const row = this.#db.prepare(`SELECT ${trackerColumns} FROM trackers WHERE name_key = ?`).get(key(name)) as
			| TrackerRow
			| undefined;
		return row && parseTracker(row);
	}

	tracker(id: string): Tracker | undefined {
		const row = this.#db.prepare(`SELECT ${trackerColumns} FROM trackers WHERE id = ?`).get(id) as
			| TrackerRow
			| undefined;
		return row && parseTracker(row);
	}

	addTracker(
		name: string,
		spec: RunRule | TrackerSpec,
		scope: "all_records" | "legacy" = "all_records",
	): "saved" | "exists" {
		const resolved: TrackerSpec =
			typeof spec === "string" ? { metric: "weekly_count", categories: runRuleCategories(spec), unit: null } : spec;
		const rule = deriveRunRule(resolved.metric, resolved.categories, resolved.unit);
		const result = this.#db
			.prepare(`INSERT INTO trackers (id, name, name_key, metric, rule, categories, unit, legacy_scope)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (name_key) DO NOTHING`)
			.run(
				randomUUID(),
				name,
				key(name),
				resolved.metric,
				rule,
				JSON.stringify(resolved.categories),
				resolved.unit,
				scope === "legacy" ? 1 : 0,
			);
		return result.changes ? "saved" : "exists";
	}

	editTracker(id: string, spec: RunRule | Pick<TrackerSpec, "categories" | "unit">, revision: number): boolean {
		const current = this.tracker(id);
		if (!current || current.revision !== revision) return false;
		const categories = typeof spec === "string" ? runRuleCategories(spec) : spec.categories;
		const unit = typeof spec === "string" ? null : spec.unit;
		const rule = deriveRunRule(current.metric, categories, unit);
		if (!sameCategories(current.categories, categories) || current.unit !== unit || current.rule !== rule) {
			this.#db
				.prepare("UPDATE trackers SET rule = ?, categories = ?, unit = ?, revision = revision + 1 WHERE id = ?")
				.run(rule, JSON.stringify(categories), unit, id);
		}
		return true;
	}

	setTrackerState(id: string, state: "paused" | "active", day = this.today): boolean {
		if (!this.tracker(id)) return false;
		const open = this.openPause(id);
		if ((state === "paused") === !!open) return true;
		this.#db.exec("BEGIN");
		try {
			if (!open) {
				// Reopening on the previous resume day joins the two adjacent pauses.
				const joined = this.#db
					.prepare("UPDATE tracker_pauses SET ends = NULL WHERE tracker_id = ? AND ends = ?")
					.run(id, day);
				if (!joined.changes) this.#db.prepare("INSERT INTO tracker_pauses VALUES (?, ?, NULL)").run(id, day);
			} else if (day <= open.starts) {
				this.#db.prepare("DELETE FROM tracker_pauses WHERE tracker_id = ? AND ends IS NULL").run(id);
			} else {
				this.#db.prepare("UPDATE tracker_pauses SET ends = ? WHERE tracker_id = ? AND ends IS NULL").run(day, id);
			}
			this.#db.prepare("UPDATE trackers SET revision = revision + 1 WHERE id = ?").run(id);
			this.#db.exec("COMMIT");
			return true;
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
	}

	openPause(id: string): Pick<Pause, "starts"> | undefined {
		return this.#db.prepare("SELECT starts FROM tracker_pauses WHERE tracker_id = ? AND ends IS NULL").get(id) as
			| Pick<Pause, "starts">
			| undefined;
	}

	propose(threadId: string, requestId: string, change: TrackerChange): boolean {
		const target = change.trackerId === undefined ? undefined : this.tracker(change.trackerId);
		if (
			change.trackerId !== undefined
				? !target ||
					(sameCategories(target.categories, change.categories) &&
						target.unit === change.unit &&
						target.metric === change.metric)
				: this.trackerNamed(change.name)
		)
			return false;
		const metric = target?.metric ?? change.metric;
		const rule = deriveRunRule(metric, change.categories, change.unit);
		const result = this.#db
			.prepare(`INSERT INTO tracker_proposals (id, thread_id, request_id, tracker_id, revision, name, metric, rule, categories, unit)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (thread_id, request_id) DO NOTHING`)
			.run(
				randomUUID(),
				threadId,
				requestId,
				target?.id ?? null,
				target?.revision ?? null,
				target?.name ?? change.name,
				metric,
				rule,
				JSON.stringify(change.categories),
				change.unit,
			);
		return !!result.changes;
	}

	proposals(threadId: string) {
		const rows = this.#db
			.prepare(`SELECT ${proposalColumns} FROM tracker_proposals WHERE thread_id = ?`)
			.all(threadId) as ProposalRow[];
		return rows.map((row) => {
			const parsed = parseProposal(row);
			return {
				id: parsed.id,
				requestId: parsed.requestId,
				trackerId: parsed.trackerId,
				name: parsed.name,
				metric: parsed.metric,
				rule: parsed.rule,
				categories: parsed.categories,
				unit: parsed.unit,
				state: parsed.state,
				legacyScope: parsed.legacyScope,
			};
		});
	}

	proposalForRequest(threadId: string, requestId: string): Proposal | undefined {
		const row = this.#db
			.prepare(`SELECT ${proposalColumns} FROM tracker_proposals WHERE thread_id = ? AND request_id = ?`)
			.get(threadId, requestId) as ProposalRow | undefined;
		return row && parseProposal(row);
	}

	decide(id: string, decision: "accept" | "decline"): Proposal["state"] | "missing" {
		const row = this.#db.prepare(`SELECT ${proposalColumns} FROM tracker_proposals WHERE id = ?`).get(id) as
			| ProposalRow
			| undefined;
		if (!row) return "missing";
		const proposal = parseProposal(row);
		if (proposal.state !== "pending") return proposal.state;
		this.#db.exec("BEGIN");
		try {
			const applied =
				decision === "accept" &&
				(proposal.trackerId && proposal.revision !== null
					? this.editTracker(
							proposal.trackerId,
							{ categories: proposal.categories, unit: proposal.unit },
							proposal.revision,
						)
					: this.addTracker(
							proposal.name,
							{ metric: proposal.metric, categories: proposal.categories, unit: proposal.unit },
							proposal.legacyScope ? "legacy" : "all_records",
						) === "saved");
			const state = decision === "decline" ? "declined" : applied ? "accepted" : "stale";
			this.#db.prepare("UPDATE tracker_proposals SET state = ? WHERE id = ?").run(state, id);
			this.#db.exec("COMMIT");
			return state;
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
	}

	snapshot(day = this.today) {
		const { start, end, through, currentWeek } = this.#week(day);
		return {
			timeZone: this.calendar.timeZone,
			start,
			end,
			currentWeek,
			goals: this.goals().map((goal) => ({
				...goal,
				materials: this.materials(goal.id),
				trackerIds: this.trackers(goal.id).map(({ id }) => id),
				recordIds: this.workouts(start, through, -1, 0, goal.id).map(({ id }) => id),
			})),
			trackers: this.trackers().map((tracker) => this.#trackerView(tracker, start, through)),
			workouts: this.workouts(start, through),
		};
	}

	#week(day: string) {
		const today = this.today;
		const start = mondayOf(day > today ? today : day);
		const end = shiftDay(start, 6);
		return { start, end, through: end < today ? end : today, currentWeek: mondayOf(today) };
	}

	trackers(goalId?: string): Tracker[] {
		const rows = (
			goalId === undefined
				? this.#db.prepare(`SELECT ${trackerColumns} FROM trackers ORDER BY rowid`).all()
				: this.#db
						.prepare(`SELECT ${trackerColumns} FROM trackers WHERE id IN
				(SELECT tracker_id FROM goal_trackers WHERE goal_id = ?) ORDER BY rowid`)
						.all(goalId)
		) as TrackerRow[];
		return rows.map(parseTracker);
	}

	workouts(start: string, end: string, limit = -1, offset = 0, goalId?: string): Workout[] {
		const filter = goalId === undefined ? "" : "AND id IN (SELECT workout_id FROM goal_workouts WHERE goal_id = ?)";
		return this.#db
			.prepare(`SELECT ${workoutColumns} FROM workouts WHERE day BETWEEN ? AND ? ${filter}
			ORDER BY day DESC, time DESC, rowid DESC LIMIT ? OFFSET ?`)
			.all(start, end, ...(goalId === undefined ? [] : [goalId]), limit, offset) as Workout[];
	}

	#matchingWorkouts(
		categories: readonly string[],
		unit: string | null,
		start: string | undefined,
		through: string,
		legacyScope: boolean,
		goalId?: string,
	): Workout[] {
		const clauses = ["day <= ?"];
		const params: (string | number)[] = [through];
		if (start !== undefined) {
			clauses.push("day >= ?");
			params.push(start);
		}
		if (legacyScope) {
			clauses.push("legacy_excluded = 0");
		}
		if (goalId !== undefined) {
			clauses.push("id IN (SELECT workout_id FROM goal_workouts WHERE goal_id = ?)");
			params.push(goalId);
		}
		const rows = this.#db
			.prepare(
				`SELECT ${workoutColumns} FROM workouts WHERE ${clauses.join(" AND ")} ORDER BY day ASC, time ASC, rowid ASC`,
			)
			.all(...params) as Workout[];
		return rows.filter(
			(row) => categories.includes(row.activity) && row.value !== null && (unit === null || row.unit === unit),
		);
	}

	#trackerView(tracker: Tracker, start: string, through: string) {
		const pauses = this.#db
			.prepare("SELECT starts, ends FROM tracker_pauses WHERE tracker_id = ? ORDER BY starts")
			.all(tracker.id) as Pause[];
		const paused = (day: string) => pauses.some(({ starts, ends }) => starts <= day && (ends === null || day < ends));
		const days = [];
		for (let day = start; day <= through; day = shiftDay(day, 1)) days.push(day);
		const pausedDays = days.filter(paused);
		const allPaused = pausedDays.length === days.length;
		const openPaused = pauses.some(({ ends }) => ends === null);

		if (tracker.metric === "value_trend") {
			const matched = this.#matchingWorkouts(
				tracker.categories,
				tracker.unit,
				undefined,
				through,
				tracker.legacyScope === 1,
			).filter(({ day }) => !paused(day));
			const trend = computeTrend(matched);
			return {
				...tracker,
				paused: openPaused,
				pausedDays,
				count: allPaused ? null : matched.length,
				sum: null as number | null,
				trend,
			};
		}

		const rows = this.#db
			.prepare(`SELECT ${workoutColumns} FROM workouts WHERE day BETWEEN ? AND ? AND legacy_excluded <= ?`)
			.all(start, through, 1 - tracker.legacyScope) as Workout[];
		const eligible = rows.filter(({ day, activity }) => !paused(day) && tracker.categories.includes(activity));

		if (tracker.metric === "weekly_sum") {
			const valued = eligible.filter(
				({ value, unit }) => value !== null && (tracker.unit === null || unit === tracker.unit),
			);
			const sum = allPaused ? null : roundValue(valued.reduce((acc, row) => acc + (row.value ?? 0), 0));
			return {
				...tracker,
				paused: openPaused,
				pausedDays,
				count: allPaused ? null : valued.length,
				sum,
				trend: undefined as TrendSummary | undefined,
			};
		}

		const count = allPaused ? null : eligible.length;
		return {
			...tracker,
			paused: openPaused,
			pausedDays,
			count,
			sum: null as number | null,
			trend: undefined as TrendSummary | undefined,
		};
	}
}

function isRunCategory(category: string): boolean {
	return category === "run" || category === "outdoor" || category === "treadmill";
}

function parseCategories(raw: string): string[] {
	const parsed = JSON.parse(raw);
	return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
}

function parseTracker(row: TrackerRow): Tracker {
	return { ...row, categories: parseCategories(row.categories) };
}

function parseProposal(row: ProposalRow): Proposal {
	return { ...row, categories: parseCategories(row.categories) };
}

function roundValue(value: number): number {
	return Math.round(value * 10_000) / 10_000;
}

function computeTrend(rows: Workout[]): TrendSummary {
	const points: TrendPoint[] = rows.slice(-10).map(({ id, day, time, value, unit, notes }) => ({
		id,
		day,
		time,
		value: value as number,
		unit: unit ?? "",
		notes,
	}));
	const latest = points.length ? points[points.length - 1] : null;
	if (points.length < 3) {
		return { latest, points, direction: "insufficient" };
	}
	const [a, b, c] = points.slice(-3).map(({ value }) => value);
	const direction: TrendDirection = a < b && b < c ? "increasing" : a > b && b > c ? "decreasing" : "mixed";
	return { latest, points, direction };
}

function key(value: string): string {
	return value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}
