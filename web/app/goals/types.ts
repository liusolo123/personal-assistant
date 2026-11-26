export type RunRule = "all" | "outdoor" | "treadmill";
export type BuiltinActivity = "run" | "outdoor" | "treadmill" | "strength";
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
	metric: TrackerMetric;
	rule: RunRule | null;
	categories: string[];
	unit: string | null;
	revision: number;
	legacyScope: 0 | 1;
	paused: boolean;
	pausedDays: string[];
	count: number | null;
	sum: number | null;
	trend?: TrendSummary;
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

export const activityLabels: Record<BuiltinActivity, string> = {
	run: "跑步",
	outdoor: "户外跑",
	treadmill: "跑步机",
	strength: "力量训练",
};

export const trendDirectionLabels: Record<TrendDirection, string> = {
	increasing: "近期连续上升",
	decreasing: "近期连续下降",
	mixed: "暂未出现一致趋势",
	insufficient: "不足 3 条记录",
};

export function isBuiltinWorkout(workout: Workout): boolean {
	return Object.hasOwn(activityLabels, workout.activity) && workout.value === null && workout.unit === null;
}

export function categoryLabel(category: string): string {
	return Object.hasOwn(activityLabels, category) ? activityLabels[category as BuiltinActivity] : category;
}

export function formatTrackerRule(tracker: Pick<Tracker, "metric" | "rule" | "categories" | "unit">): string {
	if (tracker.rule) return ruleLabels[tracker.rule];
	const cats = tracker.categories.map(categoryLabel).join(" / ");
	if (tracker.metric === "weekly_sum") return `每周累计（${cats}${tracker.unit ? ` · ${tracker.unit}` : ""}）`;
	if (tracker.metric === "value_trend") return `数值趋势（${cats}${tracker.unit ? ` · ${tracker.unit}` : ""}）`;
	return `每周计次（${cats}）`;
}

export function formatTrackerSummary(tracker: Tracker): string {
	if (tracker.count === null) return "暂停期间";
	if (tracker.metric === "weekly_sum") return `累计 ${tracker.sum ?? 0}${tracker.unit ? ` ${tracker.unit}` : ""}`;
	if (tracker.metric === "value_trend") {
		const latest = tracker.trend?.latest;
		if (!latest) return "暂无记录";
		const dir = tracker.trend ? trendDirectionLabels[tracker.trend.direction] : "";
		return `${latest.value}${latest.unit ? ` ${latest.unit}` : ""}${dir && tracker.trend?.direction !== "insufficient" ? ` · ${dir}` : ""}`;
	}
	return `已记录 ${tracker.count} 次`;
}

export function formatTrackerSchedule(tracker: Tracker): string {
	if (tracker.paused) return "当前已暂停";
	return tracker.metric === "value_trend" ? "按记录时间追踪趋势" : "按周一至周日统计";
}

export function shiftDay(day: string, amount: number): string {
	const date = new Date(`${day}T00:00:00Z`);
	date.setUTCDate(date.getUTCDate() + amount);
	return date.toISOString().slice(0, 10);
}

export function matchesTracker(workout: Workout, tracker: Tracker): boolean {
	if (!tracker.categories.includes(workout.activity)) return false;
	if (tracker.metric === "weekly_count") return true;
	return workout.value !== null && (tracker.unit === null || workout.unit === tracker.unit);
}

export function formatWeekRange(start: string, end: string): string {
	const shortDate = (day: string) => `${Number(day.slice(5, 7))}月${Number(day.slice(8, 10))}日`;
	return `${shortDate(start)}—${shortDate(end)}`;
}
