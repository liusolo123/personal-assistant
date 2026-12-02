// Updates the canonical Markdown and its per-entry change journal as one recoverable commit.
import {
	closeSync,
	existsSync,
	fsyncSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type ChangeKind, MemoryLedger, type Undo } from "./memory-ledger.ts";
import {
	appendEntry,
	containsMemoryCredential,
	digest,
	isSectioned,
	legacyItem,
	type MemoryEntry,
	type MemoryKind,
	memoryEntries,
	migrateMemory,
	sectionedMemory,
} from "./memory-markdown.ts";
import { memoryPrompt, memoryReviewBytes } from "./memory-prompt.ts";
import {
	MemoryReflection,
	type ReflectionSkipStatus,
	type ReflectionState,
	type RejectedInference,
} from "./memory-reflection.ts";

type Outcome = { kind: "saved" | "unchanged" | "conflict" | "credential" | "invalid" | "unavailable" | "unsectioned" };
type Item = { raw: string; kind: MemoryKind };
type Commit = {
	changes: readonly { kind: ChangeKind; entries: number }[];
	source: string | null;
	undo?: Omit<Undo, "revision">;
	forget?: MemoryEntry;
	remap?: readonly Undo[];
};

export type MemoryTarget = { id: string; version: string };
export type MemoryOperation = { kind: "add" } | ({ kind: "update" } & MemoryTarget);
// What a model write rests on: the user's explicit request, or cited user messages and statement entries.
export type MemoryBasis =
	| { kind: "requested" }
	| { kind: "automatic"; messages: readonly number[]; entries: readonly MemoryTarget[] };
export type MemoryWrite =
	| "saved"
	| "unchanged"
	| "conflict"
	| "old_evidence"
	| "credential"
	| "invalid"
	| "ambiguous"
	| "confirmed_entry"
	| "existing_inference"
	| "inference_evidence"
	| "insufficient_evidence"
	| "needs_review"
	| "day_inference";
// Nightly reflection may only place inferences; its receipts are separate from the chat tool's.
export type InferenceBasis = {
	kind: "automatic";
	messages: readonly number[];
	entries: readonly MemoryTarget[];
};
export type InferenceWrite =
	| "saved"
	| "unchanged"
	| "conflict"
	| "old_evidence"
	| "credential"
	| "invalid"
	| "ambiguous"
	| "existing_inference"
	| "inference_evidence"
	| "insufficient_evidence"
	| "needs_review"
	| "not_inference"
	| "rejected";
const initial = sectionedMemory("", "");

export class MemoryStore {
	readonly #path: string;
	readonly #stage: string;
	readonly #dir: string;
	readonly #db: DatabaseSync;
	readonly #ledger: MemoryLedger;
	readonly #reflection: MemoryReflection;
	readonly #expiry: NodeJS.Timeout;

	constructor(dir: string, options: { timeZone?: string } = {}) {
		this.#dir = dir;
		this.#path = join(dir, "MEMORY.md");
		this.#stage = join(dir, ".MEMORY.md.pending");
		this.#db = new DatabaseSync(join(dir, "memory.db"));
		try {
			this.#ledger = new MemoryLedger(this.#db);
			this.#reflection = new MemoryReflection(this.#db, options.timeZone ?? "Asia/Shanghai");
			this.#recover();
			this.#migrate();
			this.#ledger.prune();
		} catch (error) {
			this.#db.close();
			throw error;
		}
		this.#expiry = setInterval(() => {
			try {
				this.#ledger.prune();
				this.#reflection.prune();
			} catch {
				console.error("assistant: could not prune memory changes");
			}
		}, 60 * 60_000).unref();
	}

	close(): void {
		clearInterval(this.#expiry);
		this.#db.close();
	}

	markdown(): string {
		this.#recover();
		return existsSync(this.#path) ? readFileSync(this.#path, "utf8").replace(/\r\n?/g, "\n") : initial;
	}

	reflection(): ReflectionState {
		return this.#reflection.state();
	}

	setReflectionEnabled(enabled: boolean): ReflectionState {
		return this.#reflection.setEnabled(enabled);
	}

	reflectionCursor(): number | null {
		return this.#reflection.lastReflectedMessageAt();
	}

	reflectionLastRunDate(): string | null {
		return this.#reflection.lastRunDate();
	}

	recordReflectionSkipped(status: ReflectionSkipStatus, at: number, date: string): ReflectionState {
		return this.#reflection.recordSkipped(status, at, date);
	}

	recordReflectionSucceeded(at: number, date: string, reflectedAt: number, added: number, updated: number) {
		return this.#reflection.recordSucceeded(at, date, reflectedAt, added, updated);
	}

	recordReflectionFailed(at: number, date: string, errorSummary: string): ReflectionState {
		return this.#reflection.recordFailed(at, date, errorSummary);
	}

	rejectedInferences(): RejectedInference[] {
		return this.#reflection.rejectedInferences();
	}

	rejectInference(text: string, at?: number): void {
		this.#reflection.reject(text, at);
	}

	modelView() {
		const markdown = this.markdown();
		const versions = this.#ledger.entryVersions();
		return {
			markdown,
			entries: memoryEntries(markdown).map((entry) => ({
				id: entry.id,
				version: entryVersion(markdown, entry, versions),
				kind: entry.kind,
			})),
			forgottenAt: this.#ledger.state().forgottenAt,
		};
	}

	/** Places one model-declared statement after checking the target, the evidence and the kind rules. */
	apply(operation: MemoryOperation, kind: MemoryKind, text: string, basis: MemoryBasis, source: string): MemoryWrite {
		// Nightly reflection is the only writer of inferences (ADR 0041).
		if (kind === "inference") return "day_inference";
		const current = this.markdown();
		const entries = memoryEntries(current);
		const versions = this.#ledger.entryVersions();
		const find = (target: MemoryTarget) =>
			entries.find((entry) => entry.id === target.id && entryVersion(current, entry, versions) === target.version);
		const previous = operation.kind === "update" ? find(operation) : undefined;
		if (operation.kind === "update" && !previous) return "conflict";
		const cited = basis.kind === "automatic" ? basis.entries.map(find) : [];
		if (cited.some((entry) => !entry)) return "conflict";
		if (cited.some((entry) => entry?.kind !== "statement")) return "inference_evidence";
		// Forgetting bounds chat messages only; entries the user kept after it stay citable (ADR 0018).
		const forgottenAt = this.#ledger.state().forgottenAt ?? -Infinity;
		if (basis.kind === "automatic" && basis.messages.some((at) => at <= forgottenAt)) return "old_evidence";
		if (containsMemoryCredential(text)) return "credential";
		if (previous && entries.some((entry) => entry.id !== previous.id && entry.text === previous.text))
			return "ambiguous";
		const same = previous ? [previous] : entries.filter((entry) => entry.text === text);
		if (same.some((entry) => entry.text === text && entry.kind === kind)) return "unchanged";
		if (!previous && same.length) return "existing_inference";
		if (basis.kind === "automatic" && basis.messages.length === 0) return "insufficient_evidence";
		const change: ChangeKind = previous
			? previous.kind === "inference" && kind === "statement"
				? "confirm"
				: "correct"
			: basis.kind === "requested"
				? "remember"
				: "learn";
		return this.#write(current, entries, { text, kind }, previous, source, change) ? "saved" : "invalid";
	}

	/** Places one nightly inference after checking that its evidence, target and budget allow it (ADR 0041). */
	applyInference(operation: MemoryOperation, text: string, basis: InferenceBasis, source: string): InferenceWrite {
		const current = this.markdown();
		const entries = memoryEntries(current);
		const versions = this.#ledger.entryVersions();
		const find = (target: MemoryTarget) =>
			entries.find((entry) => entry.id === target.id && entryVersion(current, entry, versions) === target.version);
		const previous = operation.kind === "update" ? find(operation) : undefined;
		if (operation.kind === "update" && !previous) return "conflict";
		// Reflection never touches what the user stated or confirmed.
		if (previous && previous.kind !== "inference") return "not_inference";
		const cited = basis.entries.map(find);
		if (cited.some((entry) => !entry)) return "conflict";
		if (cited.some((entry) => entry?.kind !== "statement")) return "inference_evidence";
		const forgottenAt = this.#ledger.state().forgottenAt ?? -Infinity;
		if (basis.messages.some((at) => at <= forgottenAt)) return "old_evidence";
		if (containsMemoryCredential(text)) return "credential";
		// Undone or forgotten inferences never come back, even from the same message window.
		if (this.#reflection.isRejected(text)) return "rejected";
		if (previous && entries.some((entry) => entry.id !== previous.id && entry.text === previous.text))
			return "ambiguous";
		const same = previous ? [previous] : entries.filter((entry) => entry.text === text);
		if (same.some((entry) => entry.text === text && entry.kind === "inference")) return "unchanged";
		if (!previous && same.length) return "existing_inference";
		// Two independent pieces of evidence: different user messages or already-stated facts.
		const messages = new Set(basis.messages).size;
		const statements = new Set(cited.map((entry) => entry?.id)).size;
		if (messages + statements < 2) return "insufficient_evidence";
		if (!previous && Buffer.byteLength(memoryPrompt(current)) >= memoryReviewBytes) return "needs_review";
		return this.#write(
			current,
			entries,
			{ text, kind: "inference" },
			previous,
			source,
			previous ? "correct" : "infer",
		)
			? "saved"
			: "invalid";
	}

	snapshot() {
		const markdown = this.markdown();
		this.#ledger.prune();
		const state = this.#ledger.state();
		const entries = memoryEntries(markdown);
		const undoable = new Map(
			this.#ledger.undoable().flatMap((change) => {
				const entry = undoTarget(markdown, entries, change);
				return entry ? [[change.revision, entry.text] as const] : [];
			}),
		);
		return {
			markdown,
			version: `${state.revision}-${digest(markdown)}`,
			entries: entries.map(({ id, text, kind }) => ({ id, text, kind })),
			changes: this.#ledger
				.changes()
				.map((change) => ({ ...change, undoEntry: undoable.get(change.revision) ?? null })),
			forgottenAt: state.forgottenAt,
			needsReview: Buffer.byteLength(memoryPrompt(markdown)) >= memoryReviewBytes,
			reflection: this.#reflection.state(),
		};
	}

	save(version: string, draft: string): Outcome {
		const current = this.snapshot();
		if (version !== current.version) return { kind: "conflict" };
		const markdown = draft.replace(/\r\n?/g, "\n");
		if (markdown === current.markdown) return { kind: "unchanged" };
		if (!isSectioned(markdown)) return { kind: "unsectioned" };
		if (containsMemoryCredential(markdown)) return { kind: "credential" };
		this.#commit(current.markdown, markdown, { changes: savedChanges(current.markdown, markdown), source: null });
		return { kind: "saved" };
	}

	forget(version: string, id: string, source: string | null): Outcome {
		const current = this.snapshot();
		const entries = memoryEntries(current.markdown);
		const entry = entries.find((entry) => entry.id === id);
		if (version !== current.version || !entry) return { kind: "conflict" };
		const markdown = place(current.markdown, entries, entry);
		if (markdown === undefined) return { kind: "invalid" };
		this.#commit(current.markdown, markdown, { changes: [{ kind: "forget", entries: 1 }], source, forget: entry });
		if (entry.kind === "inference") this.#reflection.reject(entry.text);
		return { kind: "saved" };
	}

	/** Irreversibly forgets one entry requested in chat after checking its visible version (ADR 0029). */
	forgetTarget(target: MemoryTarget, source: string): "forgotten" | "conflict" | "invalid" {
		const current = this.markdown();
		const entries = memoryEntries(current);
		const versions = this.#ledger.entryVersions();
		const entry = entries.find(
			(candidate) => candidate.id === target.id && entryVersion(current, candidate, versions) === target.version,
		);
		if (!entry) return "conflict";
		const markdown = place(current, entries, entry);
		if (markdown === undefined) return "invalid";
		this.#commit(current, markdown, { changes: [{ kind: "forget", entries: 1 }], source, forget: entry });
		if (entry.kind === "inference") this.#reflection.reject(entry.text);
		return "forgotten";
	}

	confirm(version: string, id: string): Outcome {
		const current = this.snapshot();
		const entries = memoryEntries(current.markdown);
		const entry = entries.find((candidate) => candidate.id === id);
		if (version !== current.version || !entry || entry.kind !== "inference") return { kind: "conflict" };
		const item = { raw: `- ${entry.text}`, kind: "statement" as const };
		const markdown = place(current.markdown, entries, entry, item);
		if (markdown === undefined) return { kind: "invalid" };
		const matches = memoryEntries(markdown).filter(({ text }) => text === entry.text);
		const written = matches.length === 1 ? matches[0] : undefined;
		const undo = written && {
			entryId: written.id,
			afterHash: digest(raw(markdown, written)),
			beforeRaw: raw(current.markdown, entry),
			beforeKind: entry.kind,
		};
		this.#commit(current.markdown, markdown, { changes: [{ kind: "confirm", entries: 1 }], source: null, undo });
		return { kind: "saved" };
	}

	undo(version: string, revision: number): Outcome {
		const current = this.snapshot();
		if (version !== current.version) return { kind: "conflict" };
		const change = this.#ledger.undoable().find((change) => change.revision === revision);
		if (!change) return { kind: "unavailable" };
		const entries = memoryEntries(current.markdown);
		const entry = undoTarget(current.markdown, entries, change);
		if (!entry) return { kind: "unavailable" };
		const before =
			change.beforeRaw === null ? undefined : { raw: change.beforeRaw, kind: change.beforeKind ?? "statement" };
		const markdown = place(current.markdown, entries, entry, before);
		if (markdown === undefined) return { kind: "invalid" };
		this.#commit(current.markdown, markdown, { changes: [{ kind: "undo", entries: 1 }], source: null });
		// Undoing an inference add or update is the user rejecting that inference (ADR 0041).
		const kind = this.#ledger.changes().find((candidate) => candidate.revision === revision)?.kind;
		if (entry.kind === "inference" && (kind === "infer" || kind === "correct" || kind === "learn"))
			this.#reflection.reject(entry.text);
		return { kind: "saved" };
	}

	/** Writes what the user explicitly stated in the submitted message, so the entry is always a statement. */
	write(text: string, previous: MemoryEntry | undefined, source: string): boolean {
		const current = this.markdown();
		const entries = memoryEntries(current);
		return this.#write(
			current,
			entries,
			{ text, kind: "statement" },
			previous,
			source,
			// The user restating an inference in their own words confirms it (ADR 0016).
			previous ? (previous.kind === "inference" ? "confirm" : "correct") : "remember",
		);
	}

	#write(
		current: string,
		entries: MemoryEntry[],
		entry: { text: string; kind: MemoryKind },
		previous: MemoryEntry | undefined,
		source: string,
		change: ChangeKind,
	): boolean {
		// A moved item starts a fresh bullet; an ordered marker would renumber the other section's list.
		const marker =
			previous?.kind === entry.kind
				? (/^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+/.exec(current.slice(previous.start))?.[0] ?? "- ")
				: "- ";
		const item = { raw: `${marker}${entry.text}`, kind: entry.kind };
		const markdown = previous
			? place(current, entries, previous, item)
			: checked(appendEntry(current, entry.kind, item.raw), [
					...entries.map(({ text, kind }) => ({ text, kind })),
					entry,
				]);
		if (markdown === undefined) return false;
		const matches = memoryEntries(markdown).filter(({ text }) => text === entry.text);
		const written = matches.length === 1 ? matches[0] : undefined;
		const undo = written && {
			entryId: written.id,
			afterHash: digest(raw(markdown, written)),
			beforeRaw: previous ? raw(current, previous) : null,
			beforeKind: previous ? previous.kind : null,
		};
		this.#commit(current, markdown, { changes: [{ kind: change, entries: 1 }], source, undo });
		return true;
	}

	#commit(current: string, markdown: string, commit: Commit): void {
		const oldEntries = memoryEntries(current);
		const newEntries = memoryEntries(markdown);
		const oldById = new Map(oldEntries.map((entry) => [entry.id, entry]));
		const newIds = new Set(newEntries.map(({ id }) => id));
		const removed = oldEntries.filter(({ id }) => !newIds.has(id)).map(({ id }) => id);
		const changed = newEntries.flatMap((entry) => {
			const old = oldById.get(entry.id);
			return !old || raw(current, old) !== raw(markdown, entry) ? [entry.id] : [];
		});
		const remapped = new Set(commit.remap?.map(({ revision }) => revision));
		const invalid = this.#ledger
			.undoable()
			.filter(
				(record) =>
					!remapped.has(record.revision) &&
					(!undoTarget(current, oldEntries, record) ||
						!undoTarget(markdown, newEntries, record) ||
						record.entryId === commit.undo?.entryId ||
						(commit.forget &&
							record.beforeRaw &&
							memoryEntries(record.beforeRaw)[0]?.text === commit.forget.text)),
			)
			.map(({ revision }) => revision);
		const fd = openSync(this.#stage, "wx", 0o600);
		try {
			writeFileSync(fd, markdown, "utf8");
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		this.#syncDirectory();
		// Commit metadata and the new file's hash together; recovery only promotes that exact file.
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			this.#ledger.record(commit.changes, commit.source, invalid, commit.undo);
			this.#ledger.reviseEntries(removed, changed);
			if (commit.remap) this.#ledger.remap(commit.remap);
			this.#db.prepare("INSERT INTO memory_commit VALUES (?)").run(digest(markdown));
			this.#db.exec("COMMIT");
		} catch (error) {
			this.#db.exec("ROLLBACK");
			unlinkSync(this.#stage);
			throw error;
		}
		this.#recover();
	}

	#recover(): void {
		const pending = this.#db.prepare("SELECT hash FROM memory_commit").get() as { hash: string } | undefined;
		if (!pending) {
			if (existsSync(this.#stage)) unlinkSync(this.#stage);
			return;
		}
		const staged = existsSync(this.#stage);
		const path = staged ? this.#stage : this.#path;
		if (digest(readFileSync(path, "utf8")) !== pending.hash) throw new Error("inconsistent MEMORY.md commit");
		if (staged) renameSync(this.#stage, this.#path);
		this.#syncDirectory();
		this.#db.exec("DELETE FROM memory_commit");
	}

	// A file from before the sections is split once; each undo record follows its entry so undo keeps working.
	#migrate(): void {
		if (!existsSync(this.#path)) return;
		const current = this.markdown();
		if (isSectioned(current)) return;
		const { markdown, placed } = migrateMemory(current);
		const oldEntries = memoryEntries(current);
		const newEntries = memoryEntries(markdown);
		const remap = this.#ledger.undoable().flatMap((record) => {
			const old = undoTarget(current, oldEntries, record);
			const moved = old && placed.get(old.id);
			const entry = moved && newEntries.find(({ text, kind }) => text === moved.text && kind === moved.kind);
			if (!entry) return [];
			const before = record.beforeRaw === null ? null : legacyItem(record.beforeRaw);
			return [
				{
					revision: record.revision,
					entryId: entry.id,
					afterHash: digest(raw(markdown, entry)),
					beforeRaw: before?.raw ?? null,
					beforeKind: before?.kind ?? null,
				},
			];
		});
		this.#commit(current, markdown, {
			changes: [{ kind: "migrate", entries: newEntries.length }],
			source: null,
			remap,
		});
	}

	#syncDirectory(): void {
		const fd = openSync(this.#dir, "r");
		try {
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	}
}

function entryVersion(markdown: string, entry: MemoryEntry, versions: ReadonlyMap<string, number>): string {
	return `${versions.get(entry.id) ?? 0}-${digest(raw(markdown, entry))}`;
}

function raw(markdown: string, entry: MemoryEntry): string {
	return markdown.slice(entry.start, entry.end);
}

function undoTarget(markdown: string, entries: MemoryEntry[], change: Undo): MemoryEntry | undefined {
	const entry = entries.find(({ id }) => id === change.entryId);
	if (
		entry &&
		digest(raw(markdown, entry)) === change.afterHash &&
		entries.filter(({ text }) => text === entry.text).length === 1
	)
		return entry;
}

// Replaces the target in place, removes it, or moves it to the end of another section.
function place(markdown: string, entries: MemoryEntry[], target: MemoryEntry, item?: Item): string | undefined {
	const next = item && memoryEntries(item.raw)[0];
	if (item && !next) return;
	const inPlace = item !== undefined && next !== undefined && item.kind === target.kind;
	const middle = inPlace ? `${item.raw}\n` : "";
	const expected = entries.flatMap(({ id, text, kind }) =>
		id !== target.id ? [{ text, kind }] : inPlace ? [{ text: next.text, kind }] : [],
	);
	const before = markdown.slice(0, target.start);
	const after = markdown.slice(target.end).replace(/^\n/, "");
	// A removed item takes its blank separator with it; the text after it keeps its own.
	const head = middle ? before : before.replace(/\n+$/, "\n");
	// A blank separator can keep neighboring ordered items from becoming paragraph text.
	const spliced = [head + middle + after, `${head}${middle}\n${after}`].find((candidate) =>
		sameEntries(candidate, expected),
	);
	if (inPlace || !item || !next || spliced === undefined) return spliced;
	return checked(appendEntry(spliced, item.kind, item.raw), [...expected, { text: next.text, kind: item.kind }]);
}

function checked(markdown: string, expected: readonly Pick<MemoryEntry, "text" | "kind">[]): string | undefined {
	return sameEntries(markdown, expected) ? markdown : undefined;
}

// Order matters within each section; an appended entry is last in its own section, wherever that sits in the file.
function sameEntries(markdown: string, expected: readonly Pick<MemoryEntry, "text" | "kind">[]): boolean {
	const actual = memoryEntries(markdown);
	if (actual.length !== expected.length) return false;
	return (["statement", "inference", null] as const).every((kind) => {
		const want = expected.filter((entry) => entry.kind === kind);
		const got = actual.filter((entry) => entry.kind === kind);
		return want.length === got.length && got.every(({ text }, index) => text === want[index].text);
	});
}

// A manual save that only moves inferences under 用户陈述 confirms them; any other difference is also an edit.
function savedChanges(before: string, after: string): { kind: ChangeKind; entries: number }[] {
	const key = (text: string, kind: MemoryKind | null) => `${kind}\n${text}`;
	const result = memoryEntries(after);
	const statements = new Set(result.filter(({ kind }) => kind === "statement").map(({ text }) => text));
	const inferences = new Set(result.filter(({ kind }) => kind === "inference").map(({ text }) => text));
	const confirmed = memoryEntries(before).filter(
		({ text, kind }) => kind === "inference" && statements.has(text) && !inferences.has(text),
	);
	const moved = new Set(confirmed.map(({ text }) => text));
	const old = memoryEntries(before)
		.map(({ text, kind }) => key(text, moved.has(text) ? "statement" : kind))
		.sort();
	const now = result.map(({ text, kind }) => key(text, kind)).sort();
	const edited = !confirmed.length || old.join("\0") !== now.join("\0");
	return [
		...(confirmed.length ? [{ kind: "confirm" as const, entries: confirmed.length }] : []),
		...(edited ? [{ kind: "edit" as const, entries: result.length }] : []),
	];
}
