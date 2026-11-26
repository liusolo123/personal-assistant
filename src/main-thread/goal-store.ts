// Stores shared goals, training facts, tracker rules and their confirmation state.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { GoalCalendar, mondayOf, shiftDay } from "./goal-calendar.ts";
import { prepareGoalSchema } from "./goal-schema.ts";

export const ruleLabels = { all: "所有跑步", outdoor: "只算户外跑", treadmill: "只算跑步机" } as const;
export type RunRule = keyof typeof ruleLabels;
export const activityLabels = { run: "跑步", outdoor: "户外跑", treadmill: "跑步机", strength: "力量训练" } as const;
export type Activity = keyof typeof activityLabels;
type Goal = { id: string; title: string; area: string | null; state: "active" | "ended" };
export type WorkoutFact = { day: string; time: string | null; activity: Activity; notes: string };
type Workout = WorkoutFact & { id: string; revision: number };
type WorkoutMatch = { status: "duplicate" | "ambiguous"; record: Workout };
type Tracker = { id: string; name: string; metric: "weekly_runs"; rule: RunRule; revision: number; legacyScope: 0 | 1 };
export type GoalReference = { kind: "tracker" | "record"; id: string };
type Pause = { starts: string; ends: string | null };
type TrackerChange = { name: string; rule: RunRule; trackerId?: string };
type Proposal = {
	id: string;
	requestId: string;
	trackerId: string | null;
	revision: number | null;
	name: string;
	rule: RunRule;
	legacyScope: 0 | 1;
	state: "pending" | "accepted" | "declined" | "stale";
};

const workoutColumns = "id, day, time, activity, notes, revision";
const trackerColumns = "id, name, metric, rule, revision, legacy_scope AS legacyScope";
const proposalColumns =
	"id, request_id AS requestId, tracker_id AS trackerId, revision, name, rule, state, legacy_scope AS legacyScope";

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
		const match = this.#matchWorkout(input);
		if (match) return match;
		const record = { ...input, id: randomUUID(), revision: 1 };
		this.#db
			.prepare("INSERT INTO workouts (id, day, time, activity, notes) VALUES (?, ?, ?, ?, ?)")
			.run(record.id, record.day, record.time, record.activity, record.notes);
		return { status: "saved", record };
	}

	correctWorkout(
		current: Workout,
		input: WorkoutFact,
	): { status: "saved" | "unchanged" | "conflict"; record: Workout } | WorkoutMatch {
		if (current.day === input.day && current.time === input.time && current.activity === input.activity) {
			if (current.notes === input.notes) return { status: "unchanged", record: current };
		} else {
			const match = this.#matchWorkout(input, current.id);
			if (match) return match;
		}
		const update = this.#db
			.prepare(`UPDATE workouts SET day = ?, time = ?, activity = ?, notes = ?, revision = revision + 1
			WHERE id = ? AND revision = ?`)
			.run(input.day, input.time, input.activity, input.notes, current.id, current.revision);
		return update.changes
			? { status: "saved", record: { ...input, id: current.id, revision: current.revision + 1 } }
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

	#matchWorkout(input: WorkoutFact, excludedId = ""): WorkoutMatch | undefined {
		const sameDay = this.#db
			.prepare(`SELECT ${workoutColumns} FROM workouts WHERE day = ? AND id != ? ORDER BY rowid`)
			.all(input.day, excludedId) as Workout[];
		let ambiguous: Workout | undefined;
		for (const prior of sameDay) {
			const couldMatch =
				prior.activity === input.activity ||
				(prior.activity !== "strength" &&
					input.activity !== "strength" &&
					(prior.activity === "run" || input.activity === "run"));
			if (!couldMatch) continue;
			if (input.time !== null && input.time === prior.time) return { status: "duplicate", record: prior };
			if (input.time === null || prior.time === null) {
				if (input.time === prior.time && input.activity === prior.activity && input.notes === prior.notes)
					return { status: "duplicate", record: prior };
				ambiguous ??= prior;
			}
		}
		return ambiguous && { status: "ambiguous", record: ambiguous };
	}

	count(day: string, rule: RunRule, goalId?: string) {
		const start = mondayOf(day);
		const end = shiftDay(start, 6);
		return {
			start,
			end,
			count: this.workouts(start, end, -1, 0, goalId).filter(({ activity }) => matches(activity, rule)).length,
		};
	}

	trackerWeek(id: string, day: string) {
		const tracker = this.tracker(id);
		if (!tracker) return;
		const { start, end, through } = this.#week(day);
		return { start, end, ...this.#trackerWeek(tracker, start, through) };
	}

	trackerNamed(name: string): Tracker | undefined {
		return this.#db.prepare(`SELECT ${trackerColumns} FROM trackers WHERE name_key = ?`).get(key(name)) as
			| Tracker
			| undefined;
	}

	tracker(id: string): Tracker | undefined {
		return this.#db.prepare(`SELECT ${trackerColumns} FROM trackers WHERE id = ?`).get(id) as Tracker | undefined;
	}

	addTracker(name: string, rule: RunRule, scope: "all_records" | "legacy" = "all_records"): "saved" | "exists" {
		const result = this.#db
			.prepare(`INSERT INTO trackers (id, name, name_key, rule, legacy_scope)
			VALUES (?, ?, ?, ?, ?) ON CONFLICT (name_key) DO NOTHING`)
			.run(randomUUID(), name, key(name), rule, scope === "legacy" ? 1 : 0);
		return result.changes ? "saved" : "exists";
	}

	editTracker(id: string, rule: RunRule, revision: number): boolean {
		const current = this.tracker(id);
		if (!current || current.revision !== revision) return false;
		if (current.rule !== rule)
			this.#db.prepare("UPDATE trackers SET rule = ?, revision = revision + 1 WHERE id = ?").run(rule, id);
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
		if (change.trackerId !== undefined ? !target || target.rule === change.rule : this.trackerNamed(change.name))
			return false;
		const result = this.#db
			.prepare(`INSERT INTO tracker_proposals (id, thread_id, request_id, tracker_id, revision, name, rule)
			VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (thread_id, request_id) DO NOTHING`)
			.run(
				randomUUID(),
				threadId,
				requestId,
				target?.id ?? null,
				target?.revision ?? null,
				target?.name ?? change.name,
				change.rule,
			);
		return !!result.changes;
	}

	proposals(threadId: string) {
		const rows = this.#db
			.prepare(`SELECT ${proposalColumns} FROM tracker_proposals WHERE thread_id = ?`)
			.all(threadId) as Proposal[];
		return rows.map(({ id, requestId, trackerId, name, rule, state, legacyScope }) => ({
			id,
			requestId,
			trackerId,
			name,
			rule,
			state,
			legacyScope,
		}));
	}

	proposalForRequest(threadId: string, requestId: string): Proposal | undefined {
		return this.#db
			.prepare(`SELECT ${proposalColumns} FROM tracker_proposals WHERE thread_id = ? AND request_id = ?`)
			.get(threadId, requestId) as Proposal | undefined;
	}

	decide(id: string, decision: "accept" | "decline"): Proposal["state"] | "missing" {
		const proposal = this.#db.prepare(`SELECT ${proposalColumns} FROM tracker_proposals WHERE id = ?`).get(id) as
			| Proposal
			| undefined;
		if (!proposal) return "missing";
		if (proposal.state !== "pending") return proposal.state;
		this.#db.exec("BEGIN");
		try {
			const applied =
				decision === "accept" &&
				(proposal.trackerId && proposal.revision !== null
					? this.editTracker(proposal.trackerId, proposal.rule, proposal.revision)
					: this.addTracker(proposal.name, proposal.rule, proposal.legacyScope ? "legacy" : "all_records") ===
						"saved");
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
			trackers: this.trackers().map((tracker) => this.#trackerWeek(tracker, start, through)),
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
		return (
			goalId === undefined
				? this.#db.prepare(`SELECT ${trackerColumns} FROM trackers ORDER BY rowid`).all()
				: this.#db
						.prepare(`SELECT ${trackerColumns} FROM trackers WHERE id IN
				(SELECT tracker_id FROM goal_trackers WHERE goal_id = ?) ORDER BY rowid`)
						.all(goalId)
		) as Tracker[];
	}

	workouts(start: string, end: string, limit = -1, offset = 0, goalId?: string): Workout[] {
		const filter = goalId === undefined ? "" : "AND id IN (SELECT workout_id FROM goal_workouts WHERE goal_id = ?)";
		return this.#db
			.prepare(`SELECT ${workoutColumns} FROM workouts WHERE day BETWEEN ? AND ? ${filter}
			ORDER BY day DESC, time DESC, rowid DESC LIMIT ? OFFSET ?`)
			.all(start, end, ...(goalId === undefined ? [] : [goalId]), limit, offset) as Workout[];
	}

	#trackerWeek(tracker: Tracker, start: string, through: string) {
		const pauses = this.#db
			.prepare("SELECT starts, ends FROM tracker_pauses WHERE tracker_id = ? ORDER BY starts")
			.all(tracker.id) as Pause[];
		const paused = (day: string) => pauses.some(({ starts, ends }) => starts <= day && (ends === null || day < ends));
		const days = [];
		for (let day = start; day <= through; day = shiftDay(day, 1)) days.push(day);
		const pausedDays = days.filter(paused);
		const workouts = this.#db
			.prepare("SELECT day, activity FROM workouts WHERE day BETWEEN ? AND ? AND legacy_excluded <= ?")
			.all(start, through, 1 - tracker.legacyScope) as Pick<Workout, "day" | "activity">[];
		const count =
			pausedDays.length === days.length
				? null
				: workouts.filter(({ day, activity }) => !paused(day) && matches(activity, tracker.rule)).length;
		return { ...tracker, paused: pauses.some(({ ends }) => ends === null), pausedDays, count };
	}
}

function matches(activity: Activity, rule: RunRule): boolean {
	return rule === "all" ? activity !== "strength" : activity === rule;
}

function key(value: string): string {
	return value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}
