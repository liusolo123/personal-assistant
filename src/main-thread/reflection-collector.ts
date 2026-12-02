// Reads recent user-authored text across this account's threads for nightly reflection (ADR 0041).
import { createReadStream, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { UserMessage } from "@earendil-works/pi-ai";
import { stripTurnContextText } from "./turn-context.ts";

export type ReflectionMessage = { index: number; threadId: string; at: number; text: string };
export type ReflectionBatch = {
	messages: ReflectionMessage[];
	latestAt: number | null;
	windowStart: number;
	windowEnd: number;
};

export type ReflectionCollectorOptions = {
	dataDir: string;
	now: number;
	/** Messages at or before this instant are excluded, normally the latest forget boundary. */
	after?: number | null;
	days?: number;
	maxMessages?: number;
	maxChars?: number;
};

const dayMs = 24 * 60 * 60 * 1000;
const defaultDays = 14;
const defaultMaxMessages = 200;
const defaultMaxChars = 500;
const truncated = "…（已截断）";

type Candidate = { id: string; threadId: string; at: number; text: string };
type Entry = {
	type?: unknown;
	id?: unknown;
	targetId?: unknown;
	replacement?: unknown;
	message?: { role?: unknown; content?: unknown; timestamp?: unknown };
};

/** Collects the model-visible user text the next reflection may cite, newest-first selection then oldest-first numbering. */
export async function collectReflectionMessages(options: ReflectionCollectorOptions): Promise<ReflectionBatch> {
	const { dataDir, now } = options;
	const windowStart = now - (options.days ?? defaultDays) * dayMs;
	const floor = options.after ?? Number.NEGATIVE_INFINITY;
	const candidates: Candidate[] = [];
	const hidden = new Set<string>();
	for (const { threadId, path } of threadFiles(dataDir)) {
		await readEntries(path, (raw) => {
			const entry = raw as Entry;
			if (entry.type === "context_edit" && entry.replacement === null && typeof entry.targetId === "string") {
				hidden.add(entry.targetId);
				return;
			}
			if (entry.type !== "message" || typeof entry.id !== "string") return;
			const message = entry.message;
			if (!message || message.role !== "user") return;
			const at = message.timestamp;
			if (typeof at !== "number" || !Number.isFinite(at) || at <= windowStart || at <= floor) return;
			const content = message.content;
			if (typeof content !== "string" && !Array.isArray(content)) return;
			let text: string;
			try {
				text = (
					typeof content === "string" ? content : stripTurnContextText(content as UserMessage["content"])
				).trim();
			} catch {
				return;
			}
			candidates.push({ id: entry.id, threadId, at, text });
		});
	}
	const visible = candidates.filter(({ id }) => !hidden.has(id));
	const latest = visible.reduce<number | null>(
		(latest, { at }) => (latest === null || at > latest ? at : latest),
		null,
	);
	const messages = visible
		.filter(({ text }) => text.length > 0)
		.sort((a, b) => b.at - a.at)
		.slice(0, options.maxMessages ?? defaultMaxMessages)
		.sort((a, b) => a.at - b.at)
		.map(({ threadId, at, text }, index) => ({
			index: index + 1,
			threadId,
			at,
			text: clip(text, options.maxChars ?? defaultMaxChars),
		}));
	return { messages, latestAt: latest, windowStart, windowEnd: now };
}

function threadFiles(dataDir: string): { threadId: string; path: string }[] {
	const files: { threadId: string; path: string }[] = [];
	const main = join(dataDir, "main.jsonl");
	if (existsSync(main)) files.push({ threadId: "main", path: main });
	const root = join(dataDir, "threads");
	if (!existsSync(root)) return files;
	for (const id of readdirSync(root).sort()) {
		const path = join(root, id, "main.jsonl");
		if (existsSync(path)) files.push({ threadId: id, path });
	}
	return files;
}

async function readEntries(path: string, visit: (entry: unknown) => void): Promise<void> {
	const input = createReadStream(path, { encoding: "utf8" });
	const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
	try {
		for await (const line of lines) {
			if (!line.trim()) continue;
			let entry: unknown;
			try {
				entry = JSON.parse(line);
			} catch {
				// A partially written final line is not evidence.
				continue;
			}
			visit(entry);
		}
	} finally {
		lines.close();
		input.destroy();
	}
}

function clip(text: string, maxChars: number): string {
	const chars = Array.from(text);
	return chars.length > maxChars ? `${chars.slice(0, maxChars).join("")}${truncated}` : text;
}
