// Describes the user's assistant persona and the independent, versioned store behind it.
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

export type PersonaSnapshot = PersonaFields & {
	initialized: boolean;
	version: number;
	updatedAt: number | null;
	presets: typeof stylePresetMeta;
	limits: typeof personaLimits;
	defaultAssistantName: typeof defaultAssistantName;
};

export type PersonaInput =
	| { ok: true; fields: PersonaFields; version: number | undefined }
	| { ok: false; fields: Record<string, string> };

const emptyPersona: Persona = {
	userAddress: "",
	assistantName: "",
	stylePresets: [],
	styleNotes: "",
	basePersona: "",
	initialized: false,
	version: 0,
	updatedAt: null,
	onboardingPromptedAt: null,
};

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
	#state: Persona;

	constructor(dir: string, now: () => number = Date.now) {
		this.#path = join(dir, "persona.json");
		this.#now = now;
		this.#state = this.#load();
	}

	snapshot(): PersonaSnapshot {
		const { onboardingPromptedAt: _promptedAt, ...fields } = this.#state;
		return {
			...fields,
			presets: stylePresetMeta,
			limits: personaLimits,
			defaultAssistantName,
		};
	}

	save(fields: PersonaFields, version?: number): { kind: "saved" | "conflict"; snapshot: PersonaSnapshot } {
		if (version !== undefined && version !== this.#state.version) {
			return { kind: "conflict", snapshot: this.snapshot() };
		}
		const next: Persona = {
			...fields,
			initialized: true,
			version: this.#state.version + 1,
			updatedAt: this.#now(),
			onboardingPromptedAt: this.#state.onboardingPromptedAt,
		};
		this.#write(next);
		this.#state = next;
		for (const listener of this.#listeners) listener();
		return { kind: "saved", snapshot: this.snapshot() };
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#load(): Persona {
		if (!existsSync(this.#path)) return emptyPersona;
		let parsed: Record<string, unknown>;
		try {
			const value = JSON.parse(readFileSync(this.#path, "utf8")) as unknown;
			if (!value || typeof value !== "object" || Array.isArray(value)) return emptyPersona;
			parsed = value as Record<string, unknown>;
		} catch {
			return emptyPersona;
		}
		const presets = Array.isArray(parsed.stylePresets) ? parsed.stylePresets.filter(isStylePreset) : [];
		return {
			userAddress: storedText(parsed.userAddress, personaLimits.userAddress),
			assistantName: storedText(parsed.assistantName, personaLimits.assistantName),
			stylePresets: [...new Set(presets)].slice(0, personaLimits.stylePresets),
			styleNotes: storedText(parsed.styleNotes, personaLimits.styleNotes),
			basePersona: storedText(parsed.basePersona, personaLimits.basePersona),
			initialized: parsed.initialized === true,
			version:
				typeof parsed.version === "number" && Number.isSafeInteger(parsed.version) && parsed.version >= 0
					? parsed.version
					: 0,
			updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : null,
			onboardingPromptedAt: typeof parsed.onboardingPromptedAt === "number" ? parsed.onboardingPromptedAt : null,
		};
	}

	#write(state: Persona): void {
		const tmp = `${this.#path}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600, flush: true });
		renameSync(tmp, this.#path);
	}
}
