// Keeps user-local dates separate from server time and uses calendar days for week arithmetic.
export class GoalCalendar {
	readonly timeZone: string;
	readonly #format: Intl.DateTimeFormat;
	readonly #clock: Intl.DateTimeFormat;

	constructor(timeZone: string) {
		this.#format = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
		this.#clock = new Intl.DateTimeFormat("en-CA", {
			timeZone,
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		});
		this.timeZone = this.#format.resolvedOptions().timeZone;
	}

	day(timestamp: number): string {
		return this.#format.format(timestamp);
	}

	time(timestamp: number): string {
		return this.#clock.format(timestamp);
	}
}

export function validDay(day: string): boolean {
	if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(day)) return false;
	const timestamp = Date.parse(day);
	return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === day;
}

export function shiftDay(day: string, days: number): string {
	const date = new Date(day);
	date.setUTCDate(date.getUTCDate() + days);
	return date.toISOString().slice(0, 10);
}

export function mondayOf(day: string): string {
	return shiftDay(day, -((new Date(day).getUTCDay() + 6) % 7));
}
