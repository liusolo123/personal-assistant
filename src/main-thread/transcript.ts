// Associates raw Pi history with requests and verifies durable completion markers.

import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import type { SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";

type MessageEntry<T> = { id: string; message: T };

export type Turn = {
	user?: MessageEntry<UserMessage>;
	replies: { id: string; text: string; stopReason: AssistantMessage["stopReason"]; errorMessage?: string }[];
	insertions: Map<string, { id: string; afterReplies: number }>;
	completed: boolean;
};

const started = "personal-assistant.request-started";
const completed = "personal-assistant.request-completed";
const inserted = "personal-assistant.insertion";
const privateReply = "personal-assistant.history-reply";
const privateInsert = "personal-assistant.history-insertion";
const privateInput = "personal-assistant.private-input";
const proactiveReply = "personal-assistant.proactive-reply";
const personaOnboarding = "personal-assistant.persona-onboarding";

export function startTurn(manager: SessionManager, requestId: string): string {
	return manager.appendCustomEntry(started, requestId);
}

/** Persists the onboarding message for display only; a custom entry never enters the model context. */
export function appendPersonaOnboardingEntry(manager: SessionManager, requestId: string, text: string): string {
	startTurn(manager, requestId);
	return manager.appendCustomEntry(personaOnboarding, { text });
}

export function appendProactiveReply(manager: SessionManager, requestId: string, label: string, text: string): string {
	startTurn(manager, requestId);
	return manager.appendCustomMessageEntry(proactiveReply, `[${label}]\n\n${text}`, true, { text });
}

export function completeTurn(manager: SessionManager, requestId: string, userId: string, replyId: string): void {
	manager.appendCustomEntry(completed, [requestId, userId, replyId]);
}

export function markInsertion(manager: SessionManager, insertId: string, isolated: boolean): void {
	manager.appendCustomEntry(isolated ? privateInsert : inserted, insertId);
}

export function appendDisplayReply(manager: SessionManager, text: string): void {
	manager.appendCustomEntry(privateReply, text);
}

export function appendDisplayInput(manager: SessionManager, text: string): void {
	manager.appendCustomEntry(privateInput);
	const id = manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
	manager.appendContextEdit(id, null);
}

export function recoverDisplayInput(manager: SessionManager): void {
	const leaf = manager.getLeafEntry();
	if (leaf?.type !== "message" || leaf.message.role !== "user" || leaf.parentId === null) return;
	const prior = manager.getEntry(leaf.parentId);
	// A crash between the original message and its context edit must not expose the message on restart.
	if (prior?.type === "custom" && prior.customType === privateInput) manager.appendContextEdit(leaf.id, null);
}

export function readTurn(manager: SessionManager, startId: string, requestId: string): Turn {
	const entries: SessionEntry[] = [];
	let entry = manager.getLeafEntry();
	while (entry && entry.id !== startId) {
		entries.push(entry);
		entry = entry.parentId === null ? undefined : manager.getEntry(entry.parentId);
	}
	const reader = new TurnReader(requestId);
	if (entry) for (const item of entries.reverse()) reader.read(item);
	return reader.turn;
}

export function readHistory(manager: SessionManager): ReadonlyMap<string, Turn> {
	const turns = new Map<string, Turn>();
	let current: TurnReader | undefined;
	// Use the original entries, not the model projection that replaces old messages with a summary.
	for (const entry of manager.getEntries()) {
		// Custom entry payloads loaded from JSONL are not typed by Pi.
		if (entry.type === "custom" && entry.customType === started && typeof entry.data === "string") {
			current = new TurnReader(entry.data);
			turns.set(entry.data, current.turn);
		} else if (current) {
			current.read(entry);
		}
	}
	return turns;
}

export function messageText(content: UserMessage["content"] | AssistantMessage["content"]): string {
	return typeof content === "string"
		? content
		: content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

class TurnReader {
	readonly turn: Turn = { replies: [], insertions: new Map(), completed: false };
	readonly #requestId: string;
	#insertId: string | undefined;

	constructor(requestId: string) {
		this.#requestId = requestId;
	}

	read(entry: SessionEntry): void {
		const { turn } = this;
		const insertId = this.#insertId;
		this.#insertId = undefined;
		if (entry.type === "custom" && entry.customType === personaOnboarding && !turn.user) {
			// Custom entry payloads loaded from JSONL are not typed by Pi.
			if (typeof entry.data === "object" && entry.data !== null && "text" in entry.data) {
				const text = entry.data.text;
				if (typeof text === "string" && text) turn.replies.push({ id: entry.id, text, stopReason: "stop" });
			}
			turn.completed = true;
			return;
		}
		if (entry.type === "message") {
			const { id, message } = entry;
			if (message.role === "user") {
				if (!turn.user) turn.user = { id, message };
				else if (insertId) turn.insertions.set(insertId, { id, afterReplies: turn.replies.length });
			} else if (message.role === "assistant" && turn.user) {
				turn.replies.push({
					id,
					text: messageText(message.content),
					stopReason: message.stopReason,
					...(message.errorMessage ? { errorMessage: message.errorMessage } : {}),
				});
			}
			return;
		}
		if (entry.type === "custom_message" && entry.customType === proactiveReply) {
			const raw = typeof entry.content === "string" ? entry.content : messageText(entry.content);
			const text =
				typeof entry.details === "object" &&
				entry.details !== null &&
				"text" in entry.details &&
				typeof entry.details.text === "string"
					? entry.details.text
					: raw;
			turn.replies.push({ id: entry.id, text, stopReason: "stop" });
			turn.completed = true;
			return;
		}
		if (entry.type !== "custom" || !turn.user) return;
		const { id, customType, data } = entry;
		// Custom entry payloads are decoded from JSONL, not checked by the SDK.
		if (customType === inserted && typeof data === "string") this.#insertId = data;
		if (customType === privateInsert && typeof data === "string") {
			turn.insertions.set(data, { id, afterReplies: turn.replies.length });
		}
		if (customType === privateReply && typeof data === "string")
			turn.replies.push({ id, text: data, stopReason: "stop" });
		if (customType === completed && Array.isArray(data) && data.length === 3) {
			const reply = turn.replies.at(-1);
			turn.completed ||=
				reply?.stopReason === "stop" &&
				data[0] === this.#requestId &&
				data[1] === turn.user.id &&
				data[2] === reply.id;
		}
	}
}
