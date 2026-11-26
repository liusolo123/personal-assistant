// Computes structured schedule triggers in a configured IANA timezone without raw cron strings.

export type JobSchedule =
	| { kind: "once"; runAt: string }
	| { kind: "daily"; time: string }
	| { kind: "weekly"; weekdays: number[]; time: string }
	| { kind: "monthly"; dayOfMonth: number; time: string };

export const missedGraceWindowMs = 60 * 60 * 1000;

const timePattern = /^([01]\d|2[0-3]):([0-5]\d)$/;
const localDateTimePattern = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;
const weekdayLabels = ["", "周一", "周二", "周三", "周四", "周五", "周六", "周日"];

const weekdayIndex: Record<string, number> = {
	Mon: 1,
	Tue: 2,
	Wed: 3,
	Thu: 4,
	Fri: 5,
	Sat: 6,
	Sun: 7,
};

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
	let fmt = formatterCache.get(timeZone);
	if (!fmt) {
		fmt = new Intl.DateTimeFormat("en-US", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			weekday: "short",
			hourCycle: "h23",
		});
		formatterCache.set(timeZone, fmt);
	}
	return fmt;
}

export function localParts(
	ms: number,
	timeZone: string,
): {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
	weekday: number;
} {
	const parts = getFormatter(timeZone).formatToParts(new Date(ms));
	let year = 0;
	let month = 0;
	let day = 0;
	let hour = 0;
	let minute = 0;
	let second = 0;
	let weekday = 1;
	for (const part of parts) {
		if (part.type === "year") year = Number(part.value);
		else if (part.type === "month") month = Number(part.value);
		else if (part.type === "day") day = Number(part.value);
		else if (part.type === "hour") hour = Number(part.value) % 24;
		else if (part.type === "minute") minute = Number(part.value);
		else if (part.type === "second") second = Number(part.value);
		else if (part.type === "weekday") weekday = weekdayIndex[part.value] ?? 1;
	}
	return { year, month, day, hour, minute, second, weekday };
}

export function daysInMonth(year: number, month: number): number {
	return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function zonedToEpoch(
	year: number,
	month: number,
	day: number,
	hour: number,
	minute: number,
	timeZone: string,
	second = 0,
): number {
	const targetUtc = Date.UTC(year, month - 1, day, hour, minute, second);
	let guess = targetUtc;
	for (let i = 0; i < 3; i++) {
		const parts = localParts(guess, timeZone);
		const actualUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
		const diff = targetUtc - actualUtc;
		if (diff === 0) break;
		guess += diff;
	}
	return guess;
}

export function formatLocalDateTime(ms: number, timeZone: string): string {
	const p = localParts(ms, timeZone);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

export function parseOnceRunAt(runAt: string, timeZone: string): number | null {
	const trimmed = runAt.trim();
	const local = localDateTimePattern.exec(trimmed);
	if (local) {
		const year = Number(local[1]);
		const month = Number(local[2]);
		const day = Number(local[3]);
		const hour = Number(local[4]);
		const minute = Number(local[5]);
		const second = local[6] ? Number(local[6]) : 0;
		if (
			month < 1 ||
			month > 12 ||
			day < 1 ||
			day > daysInMonth(year, month) ||
			hour > 23 ||
			minute > 59 ||
			second > 59
		) {
			return null;
		}
		return zonedToEpoch(year, month, day, hour, minute, timeZone, second);
	}
	if (/(?:Z|[+-]\d{2}:\d{2})$/i.test(trimmed)) {
		const parsed = Date.parse(trimmed);
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

export function parseSchedule(raw: unknown, timeZone: string): JobSchedule | undefined {
	if (!raw || typeof raw !== "object" || !("kind" in raw)) return undefined;
	const kind = raw.kind;
	if (kind === "once") {
		if (!("runAt" in raw) || typeof raw.runAt !== "string") return undefined;
		const ms = parseOnceRunAt(raw.runAt, timeZone);
		if (ms === null) return undefined;
		return { kind: "once", runAt: formatLocalDateTime(ms, timeZone) };
	}
	if (kind === "daily") {
		if (!("time" in raw) || typeof raw.time !== "string" || !timePattern.test(raw.time)) return undefined;
		return { kind: "daily", time: raw.time };
	}
	if (kind === "weekly") {
		if (
			!("time" in raw) ||
			typeof raw.time !== "string" ||
			!timePattern.test(raw.time) ||
			!("weekdays" in raw) ||
			!Array.isArray(raw.weekdays) ||
			raw.weekdays.length === 0
		) {
			return undefined;
		}
		const unique = new Set<number>();
		for (const item of raw.weekdays) {
			if (typeof item !== "number" || !Number.isInteger(item) || item < 1 || item > 7) return undefined;
			unique.add(item);
		}
		return { kind: "weekly", weekdays: [...unique].sort((a, b) => a - b), time: raw.time };
	}
	if (kind === "monthly") {
		if (
			!("time" in raw) ||
			typeof raw.time !== "string" ||
			!timePattern.test(raw.time) ||
			!("dayOfMonth" in raw) ||
			typeof raw.dayOfMonth !== "number" ||
			!Number.isInteger(raw.dayOfMonth) ||
			raw.dayOfMonth < 1 ||
			raw.dayOfMonth > 31
		) {
			return undefined;
		}
		return { kind: "monthly", dayOfMonth: raw.dayOfMonth, time: raw.time };
	}
	return undefined;
}

function parseTime(time: string): { hour: number; minute: number } {
	const match = timePattern.exec(time);
	if (!match) throw new Error(`invalid schedule time: ${time}`);
	return { hour: Number(match[1]), minute: Number(match[2]) };
}

function addCalendarDays(year: number, month: number, day: number, offset: number) {
	const date = new Date(Date.UTC(year, month - 1, day + offset));
	return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

export function computeNextRunAt(schedule: JobSchedule, afterMs: number, timeZone: string): number | null {
	if (schedule.kind === "once") {
		const target = parseOnceRunAt(schedule.runAt, timeZone);
		return target !== null && target > afterMs ? target : null;
	}
	const now = localParts(afterMs, timeZone);
	const { hour, minute } = parseTime(schedule.time);
	if (schedule.kind === "daily") {
		const today = zonedToEpoch(now.year, now.month, now.day, hour, minute, timeZone);
		if (today > afterMs) return today;
		const next = addCalendarDays(now.year, now.month, now.day, 1);
		return zonedToEpoch(next.year, next.month, next.day, hour, minute, timeZone);
	}
	if (schedule.kind === "weekly") {
		const allowed = new Set(schedule.weekdays);
		for (let offset = 0; offset <= 7; offset++) {
			const date = addCalendarDays(now.year, now.month, now.day, offset);
			const candidate = zonedToEpoch(date.year, date.month, date.day, hour, minute, timeZone);
			if (candidate <= afterMs) continue;
			const parts = localParts(candidate, timeZone);
			if (allowed.has(parts.weekday)) return candidate;
		}
		return null;
	}
	// Monthly: clamp dayOfMonth to the last day of shorter months (e.g. Feb 28/29, Apr 30).
	for (let monthOffset = 0; monthOffset <= 2; monthOffset++) {
		const totalMonths = now.year * 12 + (now.month - 1) + monthOffset;
		const year = Math.floor(totalMonths / 12);
		const month = (totalMonths % 12) + 1;
		const day = Math.min(schedule.dayOfMonth, daysInMonth(year, month));
		const candidate = zonedToEpoch(year, month, day, hour, minute, timeZone);
		if (candidate > afterMs) return candidate;
	}
	return null;
}

export function describeSchedule(schedule: JobSchedule): string {
	if (schedule.kind === "once") return `一次性 ${schedule.runAt.replace("T", " ")}`;
	if (schedule.kind === "daily") return `每天 ${schedule.time}`;
	if (schedule.kind === "weekly") {
		const days = schedule.weekdays.map((d) => weekdayLabels[d] ?? "").join("、");
		return `每${days} ${schedule.time}`;
	}
	return `每月 ${schedule.dayOfMonth} 日 ${schedule.time}`;
}
