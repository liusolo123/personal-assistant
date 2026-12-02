// Runs the nightly reflection gate: window, switch, cursor and collection before any model call (ADR 0041).

import { reflectionWindow } from "./memory-reflection.ts";
import type { MemoryStore } from "./memory-store.ts";
import { localParts } from "./proactive-schedule.ts";
import { collectReflectionMessages, type ReflectionBatch } from "./reflection-collector.ts";

export type ReflectionExecutor = (batch: ReflectionBatch) => Promise<{ added: number; updated: number }>;

export type ReflectionRunnerOptions = {
	dataDir: string;
	memory: () => MemoryStore | undefined;
	timeZone: string;
	now?: () => number;
	tickIntervalMs?: number;
	/** Wired by the execution slice; without it the gate still records skips but never advances the cursor. */
	execute?: ReflectionExecutor;
	disableAutoStart?: boolean;
};

const defaultTickIntervalMs = 60_000;
const windowStartMinutes = toMinutes(reflectionWindow.start);
const windowEndMinutes = toMinutes(reflectionWindow.end);

export class ReflectionRunner {
	readonly #options: ReflectionRunnerOptions;
	#timer: NodeJS.Timeout | undefined;
	#task: Promise<void> | undefined;
	#prepared: string | undefined;
	#closing = false;

	constructor(options: ReflectionRunnerOptions) {
		this.#options = options;
	}

	start(): void {
		if (this.#closing || this.#timer) return;
		this.#timer = setInterval(() => {
			void this.tick();
		}, this.#options.tickIntervalMs ?? defaultTickIntervalMs).unref();
		void this.tick();
	}

	async close(): Promise<void> {
		this.#closing = true;
		if (this.#timer) {
			clearInterval(this.#timer);
			this.#timer = undefined;
		}
		await this.#task?.catch(() => {});
	}

	async tick(): Promise<void> {
		if (this.#closing) return;
		if (this.#task) return this.#task;
		const task = this.#run()
			.catch((error: unknown) => {
				console.error("assistant: nightly reflection gate failed", error);
			})
			.finally(() => {
				if (this.#task === task) this.#task = undefined;
			});
		this.#task = task;
		return task;
	}

	async #run(): Promise<void> {
		const memory = this.#options.memory();
		if (!memory) return;
		const now = (this.#options.now ?? Date.now)();
		const timeZone = this.#options.timeZone;
		const minutes = localMinutes(now, timeZone);
		if (minutes < windowStartMinutes || minutes > windowEndMinutes) return;
		const date = localDate(now, timeZone);
		const state = memory.reflection();
		const lastRunDate = memory.reflectionLastRunDate();
		// A user who turns the switch back on before the window closes still gets tonight's run.
		const enabledAfterDisable = state.enabled && state.lastStatus === "skipped_disabled";
		if (lastRunDate === date && !enabledAfterDisable) return;
		if (!state.enabled) {
			memory.recordReflectionSkipped("skipped_disabled", now, date);
			return;
		}
		const snapshot = memory.snapshot();
		if (snapshot.needsReview) {
			memory.recordReflectionSkipped("skipped_needs_review", now, date);
			return;
		}
		const batch = await collectReflectionMessages({
			dataDir: this.#options.dataDir,
			now,
			after: snapshot.forgottenAt,
		});
		const cursor = memory.reflectionCursor();
		const floor = Math.max(cursor ?? Number.NEGATIVE_INFINITY, snapshot.forgottenAt ?? Number.NEGATIVE_INFINITY);
		if (batch.latestAt === null || batch.latestAt <= floor) {
			memory.recordReflectionSkipped("skipped_no_new_messages", now, date);
			return;
		}
		if (!this.#options.execute) {
			this.#prepared = date;
			return;
		}
		if (this.#prepared === date) return;
		try {
			const result = await this.#options.execute(batch);
			memory.recordReflectionSucceeded(now, date, batch.latestAt, result.added, result.updated);
		} catch (error) {
			// The execution slice adds sanitized failure state and a single retry; the gate must not loop meanwhile.
			this.#prepared = date;
			console.error("assistant: nightly reflection execution failed", error);
		}
	}
}

function toMinutes(time: string): number {
	const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
	if (!match) throw new Error(`invalid reflection window: ${time}`);
	return Number(match[1]) * 60 + Number(match[2]);
}

function localMinutes(now: number, timeZone: string): number {
	const { hour, minute } = localParts(now, timeZone);
	return hour * 60 + minute;
}

function localDate(now: number, timeZone: string): string {
	const { year, month, day } = localParts(now, timeZone);
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${year}-${pad(month)}-${pad(day)}`;
}
