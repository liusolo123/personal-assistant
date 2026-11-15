// Injected time sources: the scripted assistant never reads the wall clock or sets timers directly.

/** Current time in milliseconds since the epoch. */
export type Clock = {
	now(): number;
};

/** Runs a callback after a delay; tests substitute zero-delay scheduling. */
export type Scheduler = {
	after(delayMs: number, run: () => void): void;
};

export const systemClock: Clock = {
	now: () => Date.now(),
};

/** A scheduler that keeps its pending timers so the gateway can cancel them when it shuts down. */
export type GatewayScheduler = Scheduler & {
	cancelAll(): void;
};

export function createScheduler(): GatewayScheduler {
	const timers = new Set<NodeJS.Timeout>();
	return {
		after(delayMs, run) {
			const timer = setTimeout(() => {
				timers.delete(timer);
				run();
			}, delayMs);
			timer.unref();
			timers.add(timer);
		},
		cancelAll() {
			for (const timer of timers) clearTimeout(timer);
			timers.clear();
		},
	};
}
