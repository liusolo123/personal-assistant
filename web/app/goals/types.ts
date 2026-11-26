export type RunRule = "all" | "outdoor" | "treadmill";
export type Activity = "run" | "outdoor" | "treadmill" | "strength";
export type GoalMaterial = { id: number; text: string };
export type Goal = {
	id: string;
	title: string;
	area: string | null;
	state: "active" | "ended";
	materials: GoalMaterial[];
	trackerIds: string[];
	recordIds: string[];
};
export type Tracker = {
	id: string;
	name: string;
	rule: RunRule;
	revision: number;
	legacyScope: 0 | 1;
	paused: boolean;
	pausedDays: string[];
	count: number | null;
};
export type Workout = {
	id: string;
	day: string;
	time: string | null;
	activity: Activity;
	notes: string;
	revision: number;
};
export type GoalsSnapshot = {
	timeZone: string;
	start: string;
	end: string;
	currentWeek: string;
	goals: Goal[];
	trackers: Tracker[];
	workouts: Workout[];
};

export const ruleLabels: Record<RunRule, string> = {
	all: "所有跑步",
	outdoor: "只算户外跑",
	treadmill: "只算跑步机",
};

export const activityLabels: Record<Activity, string> = {
	run: "跑步",
	outdoor: "户外跑",
	treadmill: "跑步机",
	strength: "力量训练",
};

export function shiftDay(day: string, amount: number): string {
	const date = new Date(`${day}T00:00:00Z`);
	date.setUTCDate(date.getUTCDate() + amount);
	return date.toISOString().slice(0, 10);
}

export function matchesRule(workout: Workout, rule: RunRule): boolean {
	if (rule === "outdoor") return workout.activity === "outdoor";
	if (rule === "treadmill") return workout.activity === "treadmill";
	return workout.activity !== "strength";
}

export function formatWeekRange(start: string, end: string): string {
	const shortDate = (day: string) => `${Number(day.slice(5, 7))}月${Number(day.slice(8, 10))}日`;
	return `${shortDate(start)}—${shortDate(end)}`;
}
