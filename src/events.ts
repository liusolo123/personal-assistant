// The event contract: every mutation is an ordered event, and every SSE connection starts with a snapshot.
import type { Clock } from "./clock.ts";
import type { Approval, Attachment, Goal, Message, State, Task, Thread } from "./state/types.ts";

export type EventPayload =
	| { type: "snapshot"; state: State }
	| { type: "thread.created"; thread: Thread }
	| { type: "message.created"; message: Message }
	| { type: "message.delta"; threadId: string; messageId: string; index: number; delta: string }
	| { type: "goal.updated"; goal: Goal }
	| { type: "attachment.created"; attachment: Attachment }
	| { type: "task.updated"; task: Task }
	| { type: "approval.requested"; approval: Approval }
	| { type: "approval.resolved"; approval: Approval };

/** A payload stamped with its position in the stream and the wall-clock time it happened. */
export type GatewayEvent = EventPayload & { seq: number; at: number };

export type EventWriter = (event: GatewayEvent) => void;

export class EventHub {
	#clock: Clock;
	#seq = 0;
	#writers = new Set<EventWriter>();

	constructor(clock: Clock) {
		this.#clock = clock;
	}

	/** Adds a subscriber and returns its removal. */
	subscribe(writer: EventWriter): () => void {
		this.#writers.add(writer);
		return () => {
			this.#writers.delete(writer);
		};
	}

	/** Sends one event to every subscriber in subscription order. */
	publish(payload: EventPayload): void {
		const event = this.#stamp(payload);
		for (const writer of this.#writers) writer(event);
	}

	/** Sends one event to a single subscriber, used for the initial snapshot. */
	send(writer: EventWriter, payload: EventPayload): void {
		writer(this.#stamp(payload));
	}

	#stamp(payload: EventPayload): GatewayEvent {
		this.#seq += 1;
		return { ...payload, seq: this.#seq, at: this.#clock.now() };
	}
}
