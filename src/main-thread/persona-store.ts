// Describes the user's assistant persona, its drafts, and the independent, versioned store behind them.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const personaLimits = {
	userAddress: 30,
	assistantName: 30,
	styleNotes: 200,
	basePersona: 800,
	stylePresets: 3,
} as const;

export const defaultAssistantName = "Clio";

export const stylePresetMeta = [
	{ id: "concise", label: "简洁直接" },
	{ id: "warm", label: "温暖陪伴" },
	{ id: "professional", label: "专业严谨" },
	{ id: "humorous", label: "轻松幽默" },
	{ id: "rational", label: "理性克制" },
] as const;

export type StylePresetId = (typeof stylePresetMeta)[number]["id"];

export type PersonaFields = {
	userAddress: string;
	assistantName: string;
	stylePresets: StylePresetId[];
	styleNotes: string;
	basePersona: string;
};

export type Persona = PersonaFields & {
	initialized: boolean;
	version: number;
	updatedAt: number | null;
	onboardingPromptedAt: number | null;
};

export type PersonaDraftStatus = "pending" | "confirmed" | "superseded" | "cancelled";

/** Why a draft stopped being pending; `null` while pending or after confirmation. */
export type PersonaDraftReason = "manual_save" | "replaced" | "cancelled" | null;

export type PersonaDraft = {
	id: string;
	threadId: string;
	requestId: string | null;
	fields: PersonaFields;
	keepDefault: boolean;
	status: PersonaDraftStatus;
	reason: PersonaDraftReason;
	createdAt: number;
	resolvedAt: number | null;
};

export type PersonaSnapshot = PersonaFields & {
	initialized: boolean;
	version: number;
	updatedAt: number | null;
	presets: typeof stylePresetMeta;
	limits: typeof personaLimits;
	defaultAssistantName: typeof defaultAssistantName;
	drafts: PersonaDraft[];
};

export type PersonaInput =
	| { ok: true; fields: PersonaFields; version: number | undefined }
	| { ok: false; fields: Record<string, string> };

type PersonaState = Persona & { drafts: PersonaDraft[] };

const resolvedDraftLimit = 10;

export function emptyPersonaFields(): PersonaFields {
	return { userAddress: "", assistantName: "", stylePresets: [], styleNotes: "", basePersona: "" };
}

function emptyState(): PersonaState {
	return {
		...emptyPersonaFields(),
		initialized: false,
		version: 0,
		updatedAt: null,
		onboardingPromptedAt: null,
		drafts: [],
	};
}

function isStylePreset(value: unknown): value is StylePresetId {
	return stylePresetMeta.some(({ id }) => id === value);
}

function storedText(value: unknown, limit: number): string {
	if (typeof value !== "string") return "";
	const text = value.trim();
	if (!text.isWellFormed() || text.includes("\0") || [...text].length > limit) return "";
	return text;
}

export function parsePersonaInput(body: unknown): PersonaInput {
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return { ok: false, fields: { body: "请求格式不正确。" } };
	}
	const input = body as Record<string, unknown>;
	const fields: Record<string, string> = {};
	const read = (key: keyof PersonaFields, limit: number): string => {
		const value = input[key];
		if (value === undefined || value === null) return "";
		if (typeof value !== "string") {
			fields[key] = "必须是文本。";
			return "";
		}
		const text = value.trim();
		if (!text.isWellFormed() || text.includes("\0")) {
			fields[key] = "包含不支持的字符。";
			return "";
		}
		if ([...text].length > limit) {
			fields[key] = `最多 ${limit} 个字。`;
			return "";
		}
		return text;
	};
	const userAddress = read("userAddress", personaLimits.userAddress);
	const assistantName = read("assistantName", personaLimits.assistantName);
	const styleNotes = read("styleNotes", personaLimits.styleNotes);
	const basePersona = read("basePersona", personaLimits.basePersona);
	let stylePresets: StylePresetId[] = [];
	const rawPresets = input.stylePresets;
	if (rawPresets !== undefined && rawPresets !== null) {
		if (!Array.isArray(rawPresets)) {
			fields.stylePresets = "风格标签格式不正确。";
		} else {
			const selected = new Set<StylePresetId>();
			for (const item of rawPresets) {
				if (!isStylePreset(item)) {
					fields.stylePresets = "包含无效的风格标签。";
					break;
				}
				selected.add(item);
			}
			stylePresets = [...selected];
			if (stylePresets.length > personaLimits.stylePresets) {
				fields.stylePresets = `最多选择 ${personaLimits.stylePresets} 个风格标签。`;
			}
		}
	}
	let version: number | undefined;
	const rawVersion = input.version;
	if (rawVersion !== undefined && rawVersion !== null) {
		if (typeof rawVersion !== "number" || !Number.isSafeInteger(rawVersion) || rawVersion < 0) {
			fields.version = "版本号不正确。";
		} else {
			version = rawVersion;
		}
	}
	if (Object.keys(fields).length) return { ok: false, fields };
	return { ok: true, fields: { userAddress, assistantName, stylePresets, styleNotes, basePersona }, version };
}

export class PersonaStore {
	readonly #path: string;
	readonly #now: () => number;
	readonly #listeners = new Set<() => void>();
	#state: PersonaState;

	constructor(dir: string, now: () => number = Date.now) {
		this.#path = join(dir, "persona.json");
		this.#now = now;
		this.#state = this.#load();
	}

	snapshot(): PersonaSnapshot {
		const {
			userAddress,
			assistantName,
			stylePresets,
			styleNotes,
			basePersona,
			initialized,
			version,
			updatedAt,
			drafts,
		} = this.#state;
		return {
			userAddress,
			assistantName,
			stylePresets: [...stylePresets],
			styleNotes,
			basePersona,
			initialized,
			version,
			updatedAt,
			presets: stylePresetMeta,
			limits: personaLimits,
			defaultAssistantName,
			drafts: drafts.map(cloneDraft),
		};
	}

	/** Whether the one-time onboarding message is still owed; does not reserve it. */
	pendingOnboarding(): boolean {
		return !this.#state.initialized && this.#state.onboardingPromptedAt === null;
	}

	/** Marks the one-time onboarding message as written; only the first caller wins (ADR 0040). */
	claimOnboarding(): boolean {
		if (this.#state.initialized || this.#state.onboardingPromptedAt !== null) return false;
		this.#commit({ ...this.#state, onboardingPromptedAt: this.#now() });
		return true;
	}

	submitDraft(input: {
		threadId: string;
		requestId: string | null;
		fields: PersonaFields;
		keepDefault: boolean;
	}): { kind: "created"; draft: PersonaDraft } | { kind: "locked" } {
		if (this.#state.initialized) return { kind: "locked" };
		const now = this.#now();
		const drafts = this.#state.drafts.map((draft) =>
			draft.status === "pending"
				? { ...draft, status: "superseded" as const, reason: "replaced" as const, resolvedAt: now }
				: draft,
		);
		const draft: PersonaDraft = {
			id: randomUUID(),
			threadId: input.threadId,
			requestId: input.requestId,
			fields: cloneFields(input.fields),
			keepDefault: input.keepDefault,
			status: "pending",
			reason: null,
			createdAt: now,
			resolvedAt: null,
		};
		this.#commit({ ...this.#state, drafts: pruneDrafts([...drafts, draft]) });
		this.#notify();
		return { kind: "created", draft: cloneDraft(draft) };
	}

	save(fields: PersonaFields, version?: number): { kind: "saved" | "conflict"; snapshot: PersonaSnapshot } {
		if (version !== undefined && version !== this.#state.version) {
			return { kind: "conflict", snapshot: this.snapshot() };
		}
		this.#applyInitialized(fields, "manual_save");
		return { kind: "saved", snapshot: this.snapshot() };
	}

	confirmDraft(
		id: string,
	):
		| { kind: "confirmed"; snapshot: PersonaSnapshot }
		| { kind: "locked" | "missing" | "conflict"; snapshot: PersonaSnapshot } {
		if (this.#state.initialized) return { kind: "locked", snapshot: this.snapshot() };
		const draft = this.#state.drafts.find((item) => item.id === id);
		if (!draft) return { kind: "missing", snapshot: this.snapshot() };
		if (draft.status !== "pending") return { kind: "conflict", snapshot: this.snapshot() };
		const now = this.#now();
		const drafts = this.#state.drafts.map((item) => {
			if (item.id === id) return { ...item, status: "confirmed" as const, reason: null, resolvedAt: now };
			return item.status === "pending"
				? { ...item, status: "superseded" as const, reason: "replaced" as const, resolvedAt: now }
				: item;
		});
		const fields = draft.keepDefault ? emptyPersonaFields() : draft.fields;
		this.#commit({
			...this.#state,
			...cloneFields(fields),
			initialized: true,
			version: this.#state.version + 1,
			updatedAt: now,
			drafts,
		});
		this.#notify();
		return { kind: "confirmed", snapshot: this.snapshot() };
	}

	cancelDraft(
		id: string,
	):
		| { kind: "cancelled"; snapshot: PersonaSnapshot }
		| { kind: "locked" | "missing" | "conflict"; snapshot: PersonaSnapshot } {
		if (this.#state.initialized) return { kind: "locked", snapshot: this.snapshot() };
		const draft = this.#state.drafts.find((item) => item.id === id);
		if (!draft) return { kind: "missing", snapshot: this.snapshot() };
		if (draft.status !== "pending") return { kind: "conflict", snapshot: this.snapshot() };
		const now = this.#now();
		const drafts = this.#state.drafts.map((item) =>
			item.id === id
				? { ...item, status: "cancelled" as const, reason: "cancelled" as const, resolvedAt: now }
				: item,
		);
		this.#commit({ ...this.#state, drafts });
		this.#notify();
		return { kind: "cancelled", snapshot: this.snapshot() };
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#applyInitialized(fields: PersonaFields, reason: "manual_save"): void {
		const now = this.#now();
		const drafts = this.#state.drafts.map((draft) =>
			draft.status === "pending" ? { ...draft, status: "superseded" as const, reason, resolvedAt: now } : draft,
		);
		this.#commit({
			...this.#state,
			...cloneFields(fields),
			initialized: true,
			version: this.#state.version + 1,
			updatedAt: now,
			drafts,
		});
		this.#notify();
	}

	#commit(next: PersonaState): void {
		this.#write(next);
		this.#state = next;
	}

	#notify(): void {
		for (const listener of this.#listeners) listener();
	}

	#load(): PersonaState {
		if (!existsSync(this.#path)) return emptyState();
		let parsed: Record<string, unknown>;
		try {
			const value = JSON.parse(readFileSync(this.#path, "utf8")) as unknown;
			if (!value || typeof value !== "object" || Array.isArray(value)) return emptyState();
			parsed = value as Record<string, unknown>;
		} catch {
			return emptyState();
		}
		return {
			...storedFields(parsed),
			initialized: parsed.initialized === true,
			version:
				typeof parsed.version === "number" && Number.isSafeInteger(parsed.version) && parsed.version >= 0
					? parsed.version
					: 0,
			updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : null,
			onboardingPromptedAt: typeof parsed.onboardingPromptedAt === "number" ? parsed.onboardingPromptedAt : null,
			drafts: Array.isArray(parsed.drafts) ? parsed.drafts.flatMap(storedDraft) : [],
		};
	}

	#write(state: PersonaState): void {
		const tmp = `${this.#path}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600, flush: true });
		renameSync(tmp, this.#path);
	}
}

function storedFields(value: Record<string, unknown>): PersonaFields {
	const presets = Array.isArray(value.stylePresets) ? value.stylePresets.filter(isStylePreset) : [];
	return {
		userAddress: storedText(value.userAddress, personaLimits.userAddress),
		assistantName: storedText(value.assistantName, personaLimits.assistantName),
		stylePresets: [...new Set(presets)].slice(0, personaLimits.stylePresets),
		styleNotes: storedText(value.styleNotes, personaLimits.styleNotes),
		basePersona: storedText(value.basePersona, personaLimits.basePersona),
	};
}

function storedDraft(value: unknown): PersonaDraft[] {
	if (!value || typeof value !== "object" || Array.isArray(value)) return [];
	const raw = value as Record<string, unknown>;
	if (typeof raw.id !== "string" || typeof raw.threadId !== "string") return [];
	const status: PersonaDraftStatus =
		raw.status === "confirmed" || raw.status === "superseded" || raw.status === "cancelled" ? raw.status : "pending";
	const reason: PersonaDraftReason =
		raw.reason === "manual_save" || raw.reason === "replaced" || raw.reason === "cancelled" ? raw.reason : null;
	return [
		{
			id: raw.id,
			threadId: raw.threadId,
			requestId: typeof raw.requestId === "string" ? raw.requestId : null,
			fields: storedFields(
				raw.fields && typeof raw.fields === "object" && !Array.isArray(raw.fields)
					? (raw.fields as Record<string, unknown>)
					: {},
			),
			keepDefault: raw.keepDefault === true,
			status,
			reason,
			createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0,
			resolvedAt: typeof raw.resolvedAt === "number" ? raw.resolvedAt : null,
		},
	];
}

function pruneDrafts(drafts: PersonaDraft[]): PersonaDraft[] {
	const resolved = drafts.filter(({ status }) => status !== "pending").slice(-resolvedDraftLimit);
	const keep = new Set([
		...resolved.map(({ id }) => id),
		...drafts.filter(({ status }) => status === "pending").map(({ id }) => id),
	]);
	return drafts.filter(({ id }) => keep.has(id));
}

function cloneFields(fields: PersonaFields): PersonaFields {
	return { ...fields, stylePresets: [...fields.stylePresets] };
}

function cloneDraft(draft: PersonaDraft): PersonaDraft {
	return { ...draft, fields: cloneFields(draft.fields) };
}
