// Validates shared goal fields at the HTTP and model-tool boundaries.
import { mondayOf, shiftDay, validDay } from "./goal-calendar.ts";
import type { Activity, RunRule } from "./goal-store.ts";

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

export function isActivity(value: unknown): value is Activity {
	return value === "run" || value === "outdoor" || value === "treadmill" || value === "strength";
}

export function isRunRule(value: unknown): value is RunRule {
	return value === "all" || value === "outdoor" || value === "treadmill";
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
