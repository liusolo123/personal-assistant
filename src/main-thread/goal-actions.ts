// Validates shared goal fields at the HTTP and model-tool boundaries.
import { mondayOf, shiftDay, validDay } from "./goal-calendar.ts";
import type { BuiltinActivity, RunRule, TrackerMetric } from "./goal-store.ts";

const unitSynonyms: Record<string, string> = {
	kg: "kg",
	公斤: "kg",
	千克: "kg",
	g: "g",
	克: "g",
	km: "km",
	公里: "km",
	千米: "km",
	m: "m",
	米: "m",
	min: "分钟",
	mins: "分钟",
	minute: "分钟",
	minutes: "分钟",
	分钟: "分钟",
	h: "小时",
	hr: "小时",
	hrs: "小时",
	hour: "小时",
	hours: "小时",
	小时: "小时",
	s: "秒",
	sec: "秒",
	secs: "秒",
	second: "秒",
	seconds: "秒",
	秒: "秒",
	page: "页",
	pages: "页",
	页: "页",
	ml: "ml",
	毫升: "ml",
	kcal: "kcal",
	大卡: "kcal",
	千卡: "kcal",
};

export function validGoalName(value: string): boolean {
	return value.length > 0 && value.length <= 60 && value.isWellFormed() && !/[\0\r\n]/.test(value);
}

export function validGoalText(value: string): boolean {
	return value.length > 0 && value.length <= 4000 && value.isWellFormed() && !value.includes("\0");
}

export function validWorkoutNotes(value: string): boolean {
	return value.length <= 1000 && value.isWellFormed() && !value.includes("\0");
}

export function validWorkoutTime(value: string): boolean {
	return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function isActivity(value: unknown): value is BuiltinActivity {
	return value === "run" || value === "outdoor" || value === "treadmill" || value === "strength";
}

export function isRunRule(value: unknown): value is RunRule {
	return value === "all" || value === "outdoor" || value === "treadmill";
}

export function isTrackerMetric(value: unknown): value is TrackerMetric {
	return value === "weekly_count" || value === "weekly_sum" || value === "value_trend";
}

export function normalizeCategory(value: string): string | undefined {
	const trimmed = value.normalize("NFC").trim().replace(/\s+/g, " ");
	if (!trimmed || trimmed.length > 40 || !trimmed.isWellFormed() || /[\p{Cc}\p{Cs}]/u.test(trimmed)) return;
	return /^[A-Za-z0-9 _-]+$/.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

export function normalizeCategories(values: readonly string[]): string[] | undefined {
	if (!values.length || values.length > 12) return;
	const seen = new Set<string>();
	const result: string[] = [];
	for (const raw of values) {
		const normalized = normalizeCategory(raw);
		if (!normalized) return;
		if (!seen.has(normalized)) {
			seen.add(normalized);
			result.push(normalized);
		}
	}
	return result.length ? result : undefined;
}

export function normalizeUnit(value: string): string | undefined {
	const trimmed = value.normalize("NFC").trim().replace(/\s+/g, " ");
	if (!trimmed || trimmed.length > 20 || !trimmed.isWellFormed() || /[\p{Cc}\p{Cs}]/u.test(trimmed)) return;
	const lower = trimmed.toLowerCase();
	return unitSynonyms[lower] ?? (/^[A-Za-z0-9/%_-]+$/.test(trimmed) ? lower : trimmed);
}

export function runRuleCategories(rule: RunRule): string[] {
	if (rule === "outdoor") return ["outdoor"];
	if (rule === "treadmill") return ["treadmill"];
	return ["run", "outdoor", "treadmill"];
}

export function deriveRunRule(
	metric: TrackerMetric,
	categories: readonly string[],
	unit: string | null,
): RunRule | null {
	if (metric !== "weekly_count" || unit !== null) return null;
	const sorted = [...new Set(categories)].sort().join(",");
	if (sorted === "outdoor,run,treadmill") return "all";
	if (sorted === "outdoor") return "outdoor";
	if (sorted === "treadmill") return "treadmill";
	return null;
}

export function sameCategories(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	const set = new Set(a);
	return b.every((item) => set.has(item));
}

export function goalDay(value: string, today: string): string | undefined {
	if (validDay(value)) return value;
	if (value === "今天" || value === "today") return today;
	if (value === "昨天" || value === "yesterday") return shiftDay(today, -1);
	if (value === "前天" || value === "day_before_yesterday") return shiftDay(today, -2);
	if (/^[上本这]周[一二三四五六日天]$/.test(value)) {
		const weekday = "一二三四五六日".indexOf(value[2] === "天" ? "日" : value[2]);
		return shiftDay(mondayOf(today), weekday - (value.startsWith("上") ? 7 : 0));
	}
}

export function goalRequestEvidence(text: string, evidence: string): boolean {
	const snippet = evidence.trim();
	if (!snippet) return false;
	// Match only current user-authored prose, not fenced examples, blockquotes or words inside quotation marks.
	let fence: string | undefined;
	for (const line of text.split("\n")) {
		const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
		if (fence) {
			if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
			continue;
		}
		if (marker) {
			fence = marker[1];
			continue;
		}
		if (/^\s*>/.test(line)) continue;
		const quotes = [...line.matchAll(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"|`[^`]*`/g)];
		for (let start = line.indexOf(snippet); start >= 0; start = line.indexOf(snippet, start + 1)) {
			if (!quotes.some(({ index, 0: quote }) => index <= start && start + snippet.length <= index + quote.length))
				return true;
		}
	}
	return false;
}
