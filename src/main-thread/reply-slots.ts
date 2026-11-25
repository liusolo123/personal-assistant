// Grants one reply slot at a time to waiting threads in arrival order.
export class ReplySlots {
	readonly #waiting: (() => void)[] = [];
	#available: number;

	constructor(limit: number) {
		this.#available = limit;
	}

	async run(reply: () => Promise<void>): Promise<void> {
		if (this.#available > 0) this.#available--;
		else await new Promise<void>((resolve) => this.#waiting.push(resolve));
		try {
			await reply();
		} finally {
			const next = this.#waiting.shift();
			if (next) next();
			else this.#available++;
		}
	}
}
