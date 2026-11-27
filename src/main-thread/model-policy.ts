// Manages built-in/custom model catalogs, per-user runtime policies, and probe checks (ADR 0024).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	type Api,
	InMemoryCredentialStore,
	type Model,
	type ModelThinkingLevel,
	type TextContent,
} from "@earendil-works/pi-ai";
import { completeSimple, getSupportedThinkingLevels } from "@earendil-works/pi-ai/compat";
import { ModelRuntime, type ProviderConfig, type ProviderModelConfig } from "@earendil-works/pi-coding-agent";

export type ThinkingLevel = ModelThinkingLevel;
export type ProviderKind = "builtin" | "custom";
export type CustomApi = "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai";

export const allThinkingLevels: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export const supportedCustomApis: readonly CustomApi[] = [
	"openai-completions",
	"openai-responses",
	"anthropic-messages",
	"google-generative-ai",
];

export type BuiltinCatalogModel = {
	id: string;
	name: string;
	api: string;
	supportsImages: boolean;
	reasoning: boolean;
	supportedThinkingLevels: ThinkingLevel[];
	defaultThinkingLevel: ThinkingLevel;
	contextWindow: number;
	maxTokens: number;
};

export type BuiltinCatalogProvider = {
	id: string;
	name: string;
	models: BuiltinCatalogModel[];
};

export type EffectiveProviderConfig = {
	id: string;
	kind: ProviderKind;
	builtinProviderId?: string;
	api?: string;
	baseUrl?: string;
	apiKey: string;
};

export type EffectiveModelConfig = {
	modelKey: string;
	providerId: string;
	providerKind: ProviderKind;
	builtinProviderId?: string;
	modelId: string;
	displayName: string;
	api?: string;
	baseUrl?: string;
	supportsImages: boolean;
	reasoning: boolean;
	supportedThinkingLevels: ThinkingLevel[];
	defaultThinkingLevel: ThinkingLevel;
	contextWindow: number;
	maxTokens: number;
};

export type EffectiveUserPolicy = {
	version: number;
	configured: boolean;
	defaultModelKey: string | null;
	providers: EffectiveProviderConfig[];
	models: EffectiveModelConfig[];
};

export type PublicModelOption = {
	modelKey: string;
	displayName: string;
	supportsImages: boolean;
	reasoning: boolean;
	supportedThinkingLevels: ThinkingLevel[];
	defaultThinkingLevel: ThinkingLevel;
	isDefault: boolean;
};

export type PublicModelsState = {
	defaultModelKey: string | null;
	models: PublicModelOption[];
};

export type ThreadModelSelection = {
	selectedModelKey: string | null;
	selectedThinkingLevel: ThinkingLevel | null;
	effectiveModelKey: string | null;
	effectiveThinkingLevel: ThinkingLevel;
	fallbackApplied: boolean;
};

export type BootstrapModelInfo = {
	modelSelection: string;
	providerId: string;
	kind: ProviderKind;
	builtinProviderId?: string;
	name: string;
	api?: string;
	baseUrl?: string;
	apiKey: string;
	model: {
		modelId: string;
		displayName: string;
		api?: string;
		supportsImages: boolean;
		reasoning: boolean;
		supportedThinkingLevels: ThinkingLevel[];
		defaultThinkingLevel: ThinkingLevel;
		contextWindow: number;
		maxTokens: number;
	};
};

let baselinePromise: Promise<ModelRuntime> | undefined;

export async function getBaselineModelRuntime(): Promise<ModelRuntime> {
	if (!baselinePromise) {
		baselinePromise = ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsPath: null,
			refreshOnCreate: false,
		});
	}
	return baselinePromise;
}

export async function listBuiltinCatalog(): Promise<BuiltinCatalogProvider[]> {
	const runtime = await getBaselineModelRuntime();
	const byProvider = new Map<string, BuiltinCatalogModel[]>();
	for (const model of runtime.getModelsOfType("chat")) {
		const list = byProvider.get(model.provider) ?? [];
		const supported = getSupportedThinkingLevels(model);
		list.push({
			id: model.id,
			name: model.name,
			api: model.api,
			supportsImages: model.input.includes("image"),
			reasoning: model.reasoning,
			supportedThinkingLevels: supported,
			defaultThinkingLevel: defaultThinkingFor(model.reasoning, supported),
			contextWindow: model.contextWindow,
			maxTokens: model.maxTokens,
		});
		byProvider.set(model.provider, list);
	}
	return [...byProvider.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([id, models]) => ({
			id,
			name: runtime.getProvider(id)?.name ?? id,
			models: models.sort((a, b) => a.name.localeCompare(b.name)),
		}));
}

export function defaultThinkingFor(reasoning: boolean, supported: readonly ThinkingLevel[]): ThinkingLevel {
	if (!reasoning) return "off";
	if (supported.includes("medium")) return "medium";
	if (supported.includes("low")) return "low";
	return supported.find((level) => level !== "off") ?? "off";
}

export function lowestNonOffThinking(reasoning: boolean, supported: readonly ThinkingLevel[]): ThinkingLevel {
	if (!reasoning) return "off";
	for (const level of allThinkingLevels) {
		if (level !== "off" && supported.includes(level)) return level;
	}
	return "off";
}

export function validProviderId(value: string): boolean {
	return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value);
}

export function validModelId(value: string): boolean {
	return /^[^\s/]{1,128}$/.test(value);
}

export function validThinkingLevel(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && (allThinkingLevels as readonly string[]).includes(value);
}

export function validCustomApi(value: unknown): value is CustomApi {
	return typeof value === "string" && (supportedCustomApis as readonly string[]).includes(value);
}

export function validBaseUrl(value: string): boolean {
	try {
		const parsed = new URL(value);
		if (parsed.protocol === "https:") return true;
		if (parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")) {
			return true;
		}
		return false;
	} catch {
		return false;
	}
}

export function maskApiKey(key: string): string {
	const trimmed = key.trim();
	if (!trimmed) return "";
	if (trimmed.length <= 8) return "已配置";
	return `${trimmed.slice(0, 3)}***${trimmed.slice(-4)}`;
}

export function isThinkingLevelList(value: unknown): value is ThinkingLevel[] {
	return (
		Array.isArray(value) &&
		value.length > 0 &&
		value.every(validThinkingLevel) &&
		new Set(value).size === value.length
	);
}

export function toProviderModels(
	provider: EffectiveProviderConfig,
	models: readonly EffectiveModelConfig[],
	baseline: ModelRuntime,
): ProviderModelConfig[] {
	return models.map((entry) => {
		const builtin =
			provider.kind === "builtin"
				? baseline.getModel(provider.builtinProviderId ?? provider.id, entry.modelId)
				: undefined;
		const api = (entry.api ?? builtin?.api ?? provider.api ?? "openai-completions") as Api;
		const thinkingLevelMap =
			builtin?.thinkingLevelMap ?? buildThinkingLevelMap(entry.reasoning, entry.supportedThinkingLevels);
		return {
			id: entry.modelId,
			name: entry.displayName,
			api,
			baseUrl: provider.baseUrl || builtin?.baseUrl,
			input: entry.supportsImages ? ["text", "image"] : ["text"],
			reasoning: entry.reasoning,
			thinkingLevelMap,
			contextWindow: entry.contextWindow,
			maxTokens: entry.maxTokens,
			cost: builtin?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			...(builtin?.compat ? { compat: builtin.compat } : {}),
			...(builtin?.headers ? { headers: builtin.headers } : {}),
		};
	});
}

function buildThinkingLevelMap(
	reasoning: boolean,
	supported: readonly ThinkingLevel[],
): Model<Api>["thinkingLevelMap"] | undefined {
	if (!reasoning) return undefined;
	const allow = new Set(supported);
	const map: NonNullable<Model<Api>["thinkingLevelMap"]> = {};
	for (const level of allThinkingLevels) {
		if (!allow.has(level)) map[level] = null;
		else if (level === "xhigh" || level === "max") map[level] = level;
	}
	return map;
}

export async function registerEffectivePolicyOnRuntime(
	runtime: ModelRuntime,
	policy: EffectiveUserPolicy,
	previousProviders: Set<string>,
	inUseProviders: ReadonlyMap<string, number>,
	pendingUnregister: Set<string>,
): Promise<Set<string>> {
	const baseline = await getBaselineModelRuntime();
	const activeProviderIds = new Set<string>();
	for (const provider of policy.providers) {
		const models = policy.models.filter((model) => model.providerId === provider.id);
		if (!models.length) continue;
		activeProviderIds.add(provider.id);
		pendingUnregister.delete(provider.id);
		const config: ProviderConfig = {
			name: provider.id,
			apiKey: provider.apiKey,
			...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
			...(provider.api ? { api: provider.api as Api } : {}),
			models: toProviderModels(provider, models, baseline),
		};
		runtime.registerProvider(provider.id, config);
	}
	for (const priorId of previousProviders) {
		if (activeProviderIds.has(priorId)) continue;
		if ((inUseProviders.get(priorId) ?? 0) === 0) {
			runtime.unregisterProvider(priorId);
			pendingUnregister.delete(priorId);
		} else {
			pendingUnregister.add(priorId);
		}
	}
	return activeProviderIds;
}

export async function probeProviderConnection(input: {
	provider: EffectiveProviderConfig;
	model: EffectiveModelConfig;
	timeoutMs?: number;
}): Promise<{ ok: true; modelId: string; latencyMs: number } | { ok: false; error: string }> {
	const baseline = await getBaselineModelRuntime();
	const runtime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		refreshOnCreate: false,
	});
	const config: ProviderConfig = {
		name: input.provider.id,
		apiKey: input.provider.apiKey,
		...(input.provider.baseUrl ? { baseUrl: input.provider.baseUrl } : {}),
		...(input.provider.api ? { api: input.provider.api as Api } : {}),
		models: toProviderModels(input.provider, [input.model], baseline),
	};
	runtime.registerProvider(input.provider.id, config);
	const model = runtime.getModel(input.provider.id, input.model.modelId);
	if (!model) return { ok: false, error: "未找到待测试的模型定义。" };
	const auth = await runtime.getAuth(model.provider);
	if (!auth?.auth.apiKey) return { ok: false, error: "供应商凭据未配置。" };
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 12_000);
	const startedAt = Date.now();
	try {
		const message = await completeSimple(
			model,
			{
				messages: [{ role: "user", content: "Reply with OK.", timestamp: Date.now() }],
			},
			{
				apiKey: auth.auth.apiKey,
				maxTokens: 16,
				signal: controller.signal,
			},
		);
		if (message.stopReason === "error") {
			return { ok: false, error: sanitizeProbeError(message.errorMessage) };
		}
		const hasText = message.content.some((part): part is TextContent => part.type === "text" && Boolean(part.text));
		if (!hasText && message.stopReason === "aborted") {
			return { ok: false, error: "测试连接超时，请检查接口地址与网络。" };
		}
		return { ok: true, modelId: input.model.modelId, latencyMs: Date.now() - startedAt };
	} catch (error) {
		return { ok: false, error: sanitizeProbeError(error) };
	} finally {
		clearTimeout(timer);
	}
}

function sanitizeProbeError(error: unknown): string {
	const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "连接失败";
	if (/abort|timeout|timed\s*out/i.test(raw)) return "测试连接超时，请检查接口地址或网络。";
	if (/401|403|unauthorized|invalid.*key|forbidden/i.test(raw)) return "接口鉴权失败，请检查 API 密钥是否正确。";
	if (/404|not found/i.test(raw)) return "模型或接口路径不存在（404），请检查 Base URL 与模型 ID。";
	return raw.length > 160 ? `${raw.slice(0, 160)}...` : raw;
}

export async function readBootstrapModel(
	dataDir: string,
	envModelSelection: string | undefined,
): Promise<BootstrapModelInfo | undefined> {
	if (!envModelSelection) return undefined;
	const match = /^([^/\s]+)\/(\S+)$/.exec(envModelSelection.trim());
	if (!match) return undefined;
	const [, providerId, modelId] = match;
	const agentDir = join(dataDir, "pi");
	const authPath = join(agentDir, "auth.json");
	const modelsPath = join(agentDir, "models.json");
	let runtime: ModelRuntime;
	try {
		runtime = await ModelRuntime.create({
			authPath,
			modelsPath: existsSync(modelsPath) ? modelsPath : null,
			refreshOnCreate: false,
		});
	} catch {
		return undefined;
	}
	const model = runtime.getModel(providerId, modelId);
	if (!model) return undefined;
	const auth = await runtime.getAuth(model.provider);
	const apiKey = auth?.auth.apiKey;
	if (!apiKey) return undefined;
	const baseline = await getBaselineModelRuntime();
	const isBuiltin =
		baseline.getModel(providerId, modelId) !== undefined || baseline.getProvider(providerId) !== undefined;
	const supportedThinkingLevels = getSupportedThinkingLevels(model);
	return {
		modelSelection: `${providerId}/${modelId}`,
		providerId,
		kind: isBuiltin ? "builtin" : "custom",
		...(isBuiltin ? { builtinProviderId: providerId } : {}),
		name: runtime.getProvider(providerId)?.name ?? providerId,
		api: model.api,
		...(model.baseUrl ? { baseUrl: model.baseUrl } : {}),
		apiKey,
		model: {
			modelId,
			displayName: model.name || modelId,
			api: model.api,
			supportsImages: model.input.includes("image"),
			reasoning: model.reasoning,
			supportedThinkingLevels,
			defaultThinkingLevel: defaultThinkingFor(model.reasoning, supportedThinkingLevels),
			contextWindow: model.contextWindow,
			maxTokens: model.maxTokens,
		},
	};
}

export class ModelPolicyManager {
	readonly #policyPath: string;
	readonly #runtime: ModelRuntime;
	readonly #listeners = new Set<() => void>();
	readonly #inUseProviders = new Map<string, number>();
	readonly #pendingUnregister = new Set<string>();
	#registeredProviders = new Set<string>();
	#policy: EffectiveUserPolicy;

	private constructor(policyPath: string, runtime: ModelRuntime, policy: EffectiveUserPolicy) {
		this.#policyPath = policyPath;
		this.#runtime = runtime;
		this.#policy = policy;
	}

	static async open(dataDir: string, envModelSelection?: string): Promise<ModelPolicyManager> {
		const policyPath = join(dataDir, "model-policy.json");
		const runtime = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsPath: null,
			refreshOnCreate: false,
		});
		let policy: EffectiveUserPolicy = {
			version: 0,
			configured: false,
			defaultModelKey: null,
			providers: [],
			models: [],
		};
		if (existsSync(policyPath)) {
			try {
				const parsed = JSON.parse(readFileSync(policyPath, "utf8")) as EffectiveUserPolicy;
				if (
					parsed &&
					typeof parsed === "object" &&
					Array.isArray(parsed.models) &&
					Array.isArray(parsed.providers)
				) {
					policy = parsed;
				}
			} catch {
				// Ignore corrupted local cache; bootstrap or next sync from assistant-web will restore it.
			}
		}
		if (!policy.configured) {
			const bootstrap = await readBootstrapModel(dataDir, envModelSelection);
			if (bootstrap) {
				const modelKey = `${bootstrap.providerId}/${bootstrap.model.modelId}`;
				policy = {
					version: 1,
					configured: false,
					defaultModelKey: modelKey,
					providers: [
						{
							id: bootstrap.providerId,
							kind: bootstrap.kind,
							builtinProviderId: bootstrap.builtinProviderId,
							api: bootstrap.api,
							baseUrl: bootstrap.baseUrl,
							apiKey: bootstrap.apiKey,
						},
					],
					models: [
						{
							modelKey,
							providerId: bootstrap.providerId,
							providerKind: bootstrap.kind,
							builtinProviderId: bootstrap.builtinProviderId,
							modelId: bootstrap.model.modelId,
							displayName: bootstrap.model.displayName,
							api: bootstrap.model.api,
							baseUrl: bootstrap.baseUrl,
							supportsImages: bootstrap.model.supportsImages,
							reasoning: bootstrap.model.reasoning,
							supportedThinkingLevels: bootstrap.model.supportedThinkingLevels,
							defaultThinkingLevel: bootstrap.model.defaultThinkingLevel,
							contextWindow: bootstrap.model.contextWindow,
							maxTokens: bootstrap.model.maxTokens,
						},
					],
				};
			}
		}
		const manager = new ModelPolicyManager(policyPath, runtime, policy);
		await manager.#syncRuntime();
		return manager;
	}

	get runtime(): ModelRuntime {
		return this.#runtime;
	}

	get configured(): boolean {
		return this.#policy.configured;
	}

	get version(): number {
		return this.#policy.version;
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	async applyPolicy(policy: EffectiveUserPolicy): Promise<void> {
		this.#policy = policy;
		this.#persistPolicy();
		await this.#syncRuntime();
		for (const listener of this.#listeners) listener();
	}

	publicState(): PublicModelsState {
		return {
			defaultModelKey: this.#policy.defaultModelKey,
			models: this.#policy.models.map((model) => ({
				modelKey: model.modelKey,
				displayName: model.displayName,
				supportsImages: model.supportsImages,
				reasoning: model.reasoning,
				supportedThinkingLevels: model.supportedThinkingLevels,
				defaultThinkingLevel: model.defaultThinkingLevel,
				isDefault: model.modelKey === this.#policy.defaultModelKey,
			})),
		};
	}

	findModel(modelKey: string): EffectiveModelConfig | undefined {
		return this.#policy.models.find((model) => model.modelKey === modelKey);
	}

	resolveSelection(
		savedModelKey: string | null,
		savedThinkingLevel: ThinkingLevel | null,
	): { selection: ThreadModelSelection; model: EffectiveModelConfig | null; piModel: Model<Api> | undefined } {
		const explicit = savedModelKey ? this.findModel(savedModelKey) : undefined;
		const fallback =
			!explicit && this.#policy.defaultModelKey ? this.findModel(this.#policy.defaultModelKey) : undefined;
		const model = explicit ?? fallback ?? this.#policy.models[0] ?? null;
		const fallbackApplied = Boolean(savedModelKey && !explicit && model);
		if (!model) {
			return {
				selection: {
					selectedModelKey: savedModelKey,
					selectedThinkingLevel: savedThinkingLevel,
					effectiveModelKey: null,
					effectiveThinkingLevel: "off",
					fallbackApplied: false,
				},
				model: null,
				piModel: undefined,
			};
		}
		let effectiveThinkingLevel: ThinkingLevel;
		if (!model.reasoning) {
			effectiveThinkingLevel = "off";
		} else if (!fallbackApplied && savedThinkingLevel && model.supportedThinkingLevels.includes(savedThinkingLevel)) {
			effectiveThinkingLevel = savedThinkingLevel;
		} else {
			effectiveThinkingLevel = model.defaultThinkingLevel;
		}
		return {
			selection: {
				selectedModelKey: savedModelKey,
				selectedThinkingLevel: savedThinkingLevel,
				effectiveModelKey: model.modelKey,
				effectiveThinkingLevel,
				fallbackApplied,
			},
			model,
			piModel: this.#runtime.getModel(model.providerId, model.modelId),
		};
	}

	acquireProvider(providerId: string): () => void {
		this.#inUseProviders.set(providerId, (this.#inUseProviders.get(providerId) ?? 0) + 1);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const next = (this.#inUseProviders.get(providerId) ?? 1) - 1;
			if (next <= 0) {
				this.#inUseProviders.delete(providerId);
				if (this.#pendingUnregister.delete(providerId)) {
					this.#runtime.unregisterProvider(providerId);
				}
			} else {
				this.#inUseProviders.set(providerId, next);
			}
		};
	}

	async #syncRuntime(): Promise<void> {
		this.#registeredProviders = await registerEffectivePolicyOnRuntime(
			this.#runtime,
			this.#policy,
			this.#registeredProviders,
			this.#inUseProviders,
			this.#pendingUnregister,
		);
	}

	#persistPolicy(): void {
		const dir = dirname(this.#policyPath);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const tmp = `${this.#policyPath}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(this.#policy)}\n`, { mode: 0o600, flush: true });
		renameSync(tmp, this.#policyPath);
	}
}
