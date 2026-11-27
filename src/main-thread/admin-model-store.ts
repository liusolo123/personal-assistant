// Stores administrator-managed model providers, catalog models, and per-user policies (ADR 0024).
import { DatabaseSync } from "node:sqlite";
import {
	allThinkingLevels,
	type BootstrapModelInfo,
	defaultThinkingFor,
	type EffectiveModelConfig,
	type EffectiveProviderConfig,
	type EffectiveUserPolicy,
	maskApiKey,
	type ProviderKind,
	type ThinkingLevel,
} from "./model-policy.ts";

export const managedUsers = ["assistant", "lxy"] as const;
export type ManagedUser = (typeof managedUsers)[number];

export type AdminProviderView = {
	id: string;
	kind: ProviderKind;
	builtinProviderId: string | null;
	name: string;
	api: string | null;
	baseUrl: string | null;
	hasApiKey: boolean;
	apiKeyHint: string;
	enabled: boolean;
	createdAt: number;
	updatedAt: number;
};

export type AdminModelView = {
	modelKey: string;
	providerId: string;
	modelId: string;
	displayName: string;
	api: string | null;
	supportsImages: boolean;
	reasoning: boolean;
	supportedThinkingLevels: ThinkingLevel[];
	defaultThinkingLevel: ThinkingLevel;
	contextWindow: number;
	maxTokens: number;
	enabled: boolean;
	sortOrder: number;
};

export type AdminUserPolicyView = {
	username: ManagedUser;
	defaultModelKey: string | null;
	allowedModelKeys: string[];
};

export type DefaultModelConflictUser = {
	username: ManagedUser;
	currentDefaultModelKey: string;
	candidateModelKeys: string[];
};

export type UpsertProviderInput = {
	id: string;
	kind: ProviderKind;
	builtinProviderId: string | null;
	name: string;
	api: string | null;
	baseUrl: string | null;
	apiKey?: string;
	enabled: boolean;
	replacementDefaults?: Record<string, string | null>;
};

export type UpsertModelInput = {
	providerId: string;
	modelId: string;
	displayName: string;
	api: string | null;
	supportsImages: boolean;
	reasoning: boolean;
	supportedThinkingLevels: ThinkingLevel[];
	defaultThinkingLevel: ThinkingLevel;
	contextWindow: number;
	maxTokens: number;
	enabled: boolean;
	sortOrder: number;
	replacementDefaults?: Record<string, string | null>;
};

export type MutationOutcome =
	| { kind: "saved" }
	| { kind: "missing"; error: string }
	| { kind: "invalid"; error: string }
	| { kind: "default_in_use"; affectedUsers: DefaultModelConflictUser[] };

type ProviderRow = {
	id: string;
	kind: ProviderKind;
	builtinId: string | null;
	name: string;
	api: string | null;
	baseUrl: string | null;
	apiKey: string;
	enabled: 0 | 1;
	createdAt: number;
	updatedAt: number;
};

type ModelRow = {
	modelKey: string;
	providerId: string;
	modelId: string;
	displayName: string;
	api: string | null;
	supportsImages: 0 | 1;
	reasoning: 0 | 1;
	supportedThinkingLevels: string;
	defaultThinkingLevel: ThinkingLevel;
	contextWindow: number;
	maxTokens: number;
	enabled: 0 | 1;
	sortOrder: number;
};

export class AdminModelStore {
	readonly #db: DatabaseSync;

	constructor(path: string) {
		this.#db = new DatabaseSync(path);
		try {
			this.#db.exec(`
				PRAGMA busy_timeout = 5000;
				PRAGMA foreign_keys = ON;
				PRAGMA journal_mode = WAL;
				PRAGMA synchronous = FULL;
				CREATE TABLE IF NOT EXISTS admin_meta (
					key TEXT PRIMARY KEY,
					value TEXT NOT NULL
				) STRICT;
				CREATE TABLE IF NOT EXISTS providers (
					id TEXT PRIMARY KEY,
					kind TEXT NOT NULL CHECK (kind IN ('builtin', 'custom')),
					builtin_id TEXT,
					name TEXT NOT NULL,
					api TEXT,
					base_url TEXT,
					api_key TEXT NOT NULL,
					enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL
				) STRICT;
				CREATE TABLE IF NOT EXISTS catalog_models (
					model_key TEXT PRIMARY KEY,
					provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
					model_id TEXT NOT NULL,
					display_name TEXT NOT NULL,
					api TEXT,
					supports_images INTEGER NOT NULL DEFAULT 0 CHECK (supports_images IN (0, 1)),
					reasoning INTEGER NOT NULL DEFAULT 0 CHECK (reasoning IN (0, 1)),
					supported_thinking_levels TEXT NOT NULL,
					default_thinking_level TEXT NOT NULL DEFAULT 'off',
					context_window INTEGER NOT NULL DEFAULT 128000,
					max_tokens INTEGER NOT NULL DEFAULT 16384,
					enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
					sort_order INTEGER NOT NULL DEFAULT 0,
					UNIQUE (provider_id, model_id)
				) STRICT;
				CREATE TABLE IF NOT EXISTS user_model_policy (
					username TEXT PRIMARY KEY,
					default_model_key TEXT,
					updated_at INTEGER NOT NULL
				) STRICT;
				CREATE TABLE IF NOT EXISTS user_allowed_models (
					username TEXT NOT NULL,
					model_key TEXT NOT NULL REFERENCES catalog_models(model_key) ON DELETE CASCADE,
					PRIMARY KEY (username, model_key)
				) STRICT;
			`);
			const now = Date.now();
			for (const username of managedUsers) {
				this.#db
					.prepare(
						"INSERT OR IGNORE INTO user_model_policy (username, default_model_key, updated_at) VALUES (?, NULL, ?)",
					)
					.run(username, now);
			}
			this.#db.prepare("INSERT OR IGNORE INTO admin_meta (key, value) VALUES ('initialized', '0')").run();
			this.#db.prepare("INSERT OR IGNORE INTO admin_meta (key, value) VALUES ('version', '1')").run();
		} catch (error) {
			this.#db.close();
			throw error;
		}
	}

	close(): void {
		this.#db.close();
	}

	isInitialized(): boolean {
		const row = this.#db.prepare("SELECT value FROM admin_meta WHERE key = 'initialized'").get() as
			| { value: string }
			| undefined;
		return row?.value === "1";
	}

	version(): number {
		const row = this.#db.prepare("SELECT value FROM admin_meta WHERE key = 'version'").get() as
			| { value: string }
			| undefined;
		return Number(row?.value ?? "1");
	}

	hasProvider(id: string): boolean {
		return this.#db.prepare("SELECT 1 FROM providers WHERE id = ?").get(id) !== undefined;
	}

	providerConfigForTest(
		id: string,
		overrides?: {
			kind?: ProviderKind;
			builtinProviderId?: string | null;
			api?: string | null;
			baseUrl?: string | null;
			apiKey?: string;
		},
	): EffectiveProviderConfig | undefined {
		const saved = this.#providerRow(id);
		const kind = overrides?.kind ?? saved?.kind;
		if (!kind) return undefined;
		const apiKey = overrides?.apiKey?.trim() ? overrides.apiKey.trim() : saved?.apiKey;
		if (!apiKey) return undefined;
		const builtinProviderId =
			overrides?.builtinProviderId !== undefined ? overrides.builtinProviderId : saved?.builtinId;
		const api = overrides?.api !== undefined ? overrides.api : saved?.api;
		const baseUrl = overrides?.baseUrl !== undefined ? overrides.baseUrl : saved?.baseUrl;
		return {
			id,
			kind,
			...(builtinProviderId ? { builtinProviderId } : {}),
			...(api ? { api } : {}),
			...(baseUrl ? { baseUrl } : {}),
			apiKey,
		};
	}

	bootstrap(info: BootstrapModelInfo): boolean {
		if (this.isInitialized()) return false;
		const now = Date.now();
		const modelKey = `${info.providerId}/${info.model.modelId}`;
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			if (this.isInitialized()) {
				this.#db.exec("ROLLBACK");
				return false;
			}
			this.#db
				.prepare(
					`INSERT INTO providers (id, kind, builtin_id, name, api, base_url, api_key, enabled, created_at, updated_at)
					VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
				)
				.run(
					info.providerId,
					info.kind,
					info.builtinProviderId ?? null,
					info.name,
					info.api ?? null,
					info.baseUrl ?? null,
					info.apiKey,
					now,
					now,
				);
			this.#db
				.prepare(
					`INSERT INTO catalog_models
					(model_key, provider_id, model_id, display_name, api, supports_images, reasoning,
					 supported_thinking_levels, default_thinking_level, context_window, max_tokens, enabled, sort_order)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0)`,
				)
				.run(
					modelKey,
					info.providerId,
					info.model.modelId,
					info.model.displayName,
					info.model.api ?? null,
					info.model.supportsImages ? 1 : 0,
					info.model.reasoning ? 1 : 0,
					JSON.stringify(info.model.supportedThinkingLevels),
					info.model.defaultThinkingLevel,
					info.model.contextWindow,
					info.model.maxTokens,
				);
			for (const username of managedUsers) {
				this.#db
					.prepare("INSERT OR IGNORE INTO user_allowed_models (username, model_key) VALUES (?, ?)")
					.run(username, modelKey);
				this.#db
					.prepare("UPDATE user_model_policy SET default_model_key = ?, updated_at = ? WHERE username = ?")
					.run(modelKey, now, username);
			}
			this.#markInitializedAndBump(now);
			this.#db.exec("COMMIT");
			return true;
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
	}

	overview(): {
		providers: AdminProviderView[];
		models: AdminModelView[];
		users: AdminUserPolicyView[];
	} {
		const providers = this.#providerRows().map((row) => ({
			id: row.id,
			kind: row.kind,
			builtinProviderId: row.builtinId,
			name: row.name,
			api: row.api,
			baseUrl: row.baseUrl,
			hasApiKey: Boolean(row.apiKey),
			apiKeyHint: maskApiKey(row.apiKey),
			enabled: row.enabled === 1,
			createdAt: row.createdAt,
			updatedAt: row.updatedAt,
		}));
		const models = this.#modelRows().map((row) => toAdminModelView(row));
		const activeKeys = new Set(this.#enabledActiveModelKeys());
		const users = managedUsers.map((username) => {
			const policy = this.#userPolicyRow(username);
			const allowedModelKeys = this.#userAllowedKeys(username).filter((key) => activeKeys.has(key));
			const defaultModelKey =
				policy?.defaultModelKey && allowedModelKeys.includes(policy.defaultModelKey)
					? policy.defaultModelKey
					: null;
			return {
				username,
				defaultModelKey,
				allowedModelKeys,
			};
		});
		return { providers, models, users };
	}

	upsertProvider(input: UpsertProviderInput): MutationOutcome {
		const now = Date.now();
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			const existing = this.#providerRow(input.id);
			const apiKey = input.apiKey?.trim() ? input.apiKey.trim() : existing?.apiKey;
			if (!apiKey) {
				this.#db.exec("ROLLBACK");
				return { kind: "invalid", error: "首次配置供应商必须填写 API 密钥。" };
			}
			if (existing && !input.enabled) {
				const removedKeys = new Set(
					this.#modelRows()
						.filter((row) => row.providerId === input.id)
						.map((row) => row.modelKey),
				);
				const conflict = this.#checkDefaultImpact(removedKeys, input.replacementDefaults);
				if (conflict) {
					this.#db.exec("ROLLBACK");
					return conflict;
				}
			}
			if (existing) {
				this.#db
					.prepare(
						`UPDATE providers
						SET kind = ?, builtin_id = ?, name = ?, api = ?, base_url = ?, api_key = ?, enabled = ?, updated_at = ?
						WHERE id = ?`,
					)
					.run(
						input.kind,
						input.builtinProviderId,
						input.name,
						input.api,
						input.baseUrl,
						apiKey,
						input.enabled ? 1 : 0,
						now,
						input.id,
					);
			} else {
				this.#db
					.prepare(
						`INSERT INTO providers (id, kind, builtin_id, name, api, base_url, api_key, enabled, created_at, updated_at)
						VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					)
					.run(
						input.id,
						input.kind,
						input.builtinProviderId,
						input.name,
						input.api,
						input.baseUrl,
						apiKey,
						input.enabled ? 1 : 0,
						now,
						now,
					);
			}
			if (existing && !input.enabled) {
				if (input.replacementDefaults) {
					this.#applyReplacementDefaults(input.replacementDefaults, now);
				}
				this.#db
					.prepare(
						"DELETE FROM user_allowed_models WHERE model_key IN (SELECT model_key FROM catalog_models WHERE provider_id = ?)",
					)
					.run(input.id);
			}
			this.#markInitializedAndBump(now);
			this.#db.exec("COMMIT");
			return { kind: "saved" };
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
	}

	deleteProvider(id: string, replacementDefaults?: Record<string, string | null>): MutationOutcome {
		const now = Date.now();
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			const existing = this.#providerRow(id);
			if (!existing) {
				this.#db.exec("ROLLBACK");
				return { kind: "missing", error: "供应商不存在。" };
			}
			const removedKeys = new Set(
				this.#modelRows()
					.filter((row) => row.providerId === id)
					.map((row) => row.modelKey),
			);
			const conflict = this.#checkDefaultImpact(removedKeys, replacementDefaults);
			if (conflict) {
				this.#db.exec("ROLLBACK");
				return conflict;
			}
			if (replacementDefaults) this.#applyReplacementDefaults(replacementDefaults, now);
			this.#db.prepare("DELETE FROM providers WHERE id = ?").run(id);
			this.#markInitializedAndBump(now);
			this.#db.exec("COMMIT");
			return { kind: "saved" };
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
	}

	upsertModel(input: UpsertModelInput): MutationOutcome {
		const now = Date.now();
		const modelKey = `${input.providerId}/${input.modelId}`;
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			const provider = this.#providerRow(input.providerId);
			if (!provider) {
				this.#db.exec("ROLLBACK");
				return { kind: "missing", error: "所属供应商不存在。" };
			}
			const existing = this.#modelRow(modelKey);
			if (existing && !input.enabled) {
				const conflict = this.#checkDefaultImpact(new Set([modelKey]), input.replacementDefaults);
				if (conflict) {
					this.#db.exec("ROLLBACK");
					return conflict;
				}
			}
			const supported = input.reasoning
				? input.supportedThinkingLevels.length
					? input.supportedThinkingLevels
					: [...allThinkingLevels]
				: (["off"] as ThinkingLevel[]);
			const defaultThinking = input.reasoning
				? supported.includes(input.defaultThinkingLevel)
					? input.defaultThinkingLevel
					: defaultThinkingFor(true, supported)
				: "off";
			if (existing) {
				this.#db
					.prepare(
						`UPDATE catalog_models
						SET display_name = ?, api = ?, supports_images = ?, reasoning = ?,
							supported_thinking_levels = ?, default_thinking_level = ?,
							context_window = ?, max_tokens = ?, enabled = ?, sort_order = ?
						WHERE model_key = ?`,
					)
					.run(
						input.displayName,
						input.api,
						input.supportsImages ? 1 : 0,
						input.reasoning ? 1 : 0,
						JSON.stringify(supported),
						defaultThinking,
						input.contextWindow,
						input.maxTokens,
						input.enabled ? 1 : 0,
						input.sortOrder,
						modelKey,
					);
			} else {
				this.#db
					.prepare(
						`INSERT INTO catalog_models
						(model_key, provider_id, model_id, display_name, api, supports_images, reasoning,
						 supported_thinking_levels, default_thinking_level, context_window, max_tokens, enabled, sort_order)
						VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					)
					.run(
						modelKey,
						input.providerId,
						input.modelId,
						input.displayName,
						input.api,
						input.supportsImages ? 1 : 0,
						input.reasoning ? 1 : 0,
						JSON.stringify(supported),
						defaultThinking,
						input.contextWindow,
						input.maxTokens,
						input.enabled ? 1 : 0,
						input.sortOrder,
					);
			}
			if (existing && !input.enabled) {
				if (input.replacementDefaults) {
					this.#applyReplacementDefaults(input.replacementDefaults, now);
				}
				this.#db.prepare("DELETE FROM user_allowed_models WHERE model_key = ?").run(modelKey);
			}
			this.#markInitializedAndBump(now);
			this.#db.exec("COMMIT");
			return { kind: "saved" };
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
	}

	deleteModel(modelKey: string, replacementDefaults?: Record<string, string | null>): MutationOutcome {
		const now = Date.now();
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			if (!this.#modelRow(modelKey)) {
				this.#db.exec("ROLLBACK");
				return { kind: "missing", error: "模型条目不存在。" };
			}
			const conflict = this.#checkDefaultImpact(new Set([modelKey]), replacementDefaults);
			if (conflict) {
				this.#db.exec("ROLLBACK");
				return conflict;
			}
			if (replacementDefaults) this.#applyReplacementDefaults(replacementDefaults, now);
			this.#db.prepare("DELETE FROM catalog_models WHERE model_key = ?").run(modelKey);
			this.#markInitializedAndBump(now);
			this.#db.exec("COMMIT");
			return { kind: "saved" };
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
	}

	setUserModels(
		username: ManagedUser,
		allowedModelKeys: readonly string[],
		defaultModelKey: string | null,
	): MutationOutcome {
		const now = Date.now();
		const uniqueKeys = [...new Set(allowedModelKeys)];
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			const activeKeys = new Set(this.#enabledActiveModelKeys());
			for (const key of uniqueKeys) {
				if (!activeKeys.has(key)) {
					this.#db.exec("ROLLBACK");
					return { kind: "invalid", error: `模型 ${key} 不存在或未启用。` };
				}
			}
			if (uniqueKeys.length > 0 && (!defaultModelKey || !uniqueKeys.includes(defaultModelKey))) {
				this.#db.exec("ROLLBACK");
				return { kind: "invalid", error: "存在可用模型时，必须从可用列表中指定一个默认模型。" };
			}
			if (uniqueKeys.length === 0 && defaultModelKey !== null) {
				this.#db.exec("ROLLBACK");
				return { kind: "invalid", error: "清空可用模型时，默认模型也应为空。" };
			}
			this.#db.prepare("DELETE FROM user_allowed_models WHERE username = ?").run(username);
			const insert = this.#db.prepare("INSERT INTO user_allowed_models (username, model_key) VALUES (?, ?)");
			for (const key of uniqueKeys) insert.run(username, key);
			this.#db
				.prepare("UPDATE user_model_policy SET default_model_key = ?, updated_at = ? WHERE username = ?")
				.run(defaultModelKey, now, username);
			this.#markInitializedAndBump(now);
			this.#db.exec("COMMIT");
			return { kind: "saved" };
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
	}

	effectivePolicy(username: ManagedUser): EffectiveUserPolicy {
		const version = this.version();
		const configured = this.isInitialized();
		const userPolicy = this.#userPolicyRow(username);
		const allowed = new Set(this.#userAllowedKeys(username));
		const providersById = new Map(
			this.#providerRows()
				.filter((row) => row.enabled === 1)
				.map((row) => [row.id, row]),
		);
		const models: EffectiveModelConfig[] = [];
		const usedProviderIds = new Set<string>();
		for (const row of this.#modelRows()) {
			if (row.enabled !== 1 || !allowed.has(row.modelKey)) continue;
			const provider = providersById.get(row.providerId);
			if (!provider) continue;
			usedProviderIds.add(provider.id);
			const view = toAdminModelView(row);
			models.push({
				modelKey: view.modelKey,
				providerId: view.providerId,
				providerKind: provider.kind,
				...(provider.builtinId ? { builtinProviderId: provider.builtinId } : {}),
				modelId: view.modelId,
				displayName: view.displayName,
				...(view.api ? { api: view.api } : provider.api ? { api: provider.api } : {}),
				...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
				supportsImages: view.supportsImages,
				reasoning: view.reasoning,
				supportedThinkingLevels: view.supportedThinkingLevels,
				defaultThinkingLevel: view.defaultThinkingLevel,
				contextWindow: view.contextWindow,
				maxTokens: view.maxTokens,
			});
		}
		const providers: EffectiveProviderConfig[] = [];
		for (const id of usedProviderIds) {
			const provider = providersById.get(id);
			if (!provider) continue;
			providers.push({
				id: provider.id,
				kind: provider.kind,
				...(provider.builtinId ? { builtinProviderId: provider.builtinId } : {}),
				...(provider.api ? { api: provider.api } : {}),
				...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
				apiKey: provider.apiKey,
			});
		}
		const modelKeys = new Set(models.map((item) => item.modelKey));
		const defaultModelKey =
			userPolicy?.defaultModelKey && modelKeys.has(userPolicy.defaultModelKey)
				? userPolicy.defaultModelKey
				: (models[0]?.modelKey ?? null);
		return {
			version,
			configured,
			defaultModelKey,
			providers,
			models,
		};
	}

	#checkDefaultImpact(
		removingKeys: ReadonlySet<string>,
		replacementDefaults?: Record<string, string | null>,
	): { kind: "default_in_use"; affectedUsers: DefaultModelConflictUser[] } | undefined {
		if (!removingKeys.size) return undefined;
		const activeKeys = new Set(this.#enabledActiveModelKeys().filter((key) => !removingKeys.has(key)));
		const affectedUsers: DefaultModelConflictUser[] = [];
		for (const username of managedUsers) {
			const currentDefault = this.#userPolicyRow(username)?.defaultModelKey;
			if (!currentDefault || !removingKeys.has(currentDefault)) continue;
			const candidates = this.#userAllowedKeys(username).filter((key) => activeKeys.has(key));
			const hasReplacement = replacementDefaults !== undefined && Object.hasOwn(replacementDefaults, username);
			const replacement = hasReplacement ? replacementDefaults[username] : undefined;
			const validReplacement =
				(candidates.length === 0 && replacement === null) ||
				(typeof replacement === "string" && candidates.includes(replacement));
			if (!validReplacement) {
				affectedUsers.push({
					username,
					currentDefaultModelKey: currentDefault,
					candidateModelKeys: candidates,
				});
			}
		}
		return affectedUsers.length ? { kind: "default_in_use", affectedUsers } : undefined;
	}

	#applyReplacementDefaults(replacementDefaults: Record<string, string | null>, now: number): void {
		for (const username of managedUsers) {
			if (!Object.hasOwn(replacementDefaults, username)) continue;
			this.#db
				.prepare("UPDATE user_model_policy SET default_model_key = ?, updated_at = ? WHERE username = ?")
				.run(replacementDefaults[username] ?? null, now, username);
		}
	}

	#markInitializedAndBump(now: number): void {
		const nextVersion = Math.max(now, this.version() + 1);
		this.#db.prepare("UPDATE admin_meta SET value = '1' WHERE key = 'initialized'").run();
		this.#db.prepare("UPDATE admin_meta SET value = ? WHERE key = 'version'").run(String(nextVersion));
	}

	#enabledActiveModelKeys(): string[] {
		return (
			this.#db
				.prepare(
					`SELECT m.model_key AS modelKey FROM catalog_models m
					JOIN providers p ON p.id = m.provider_id
					WHERE m.enabled = 1 AND p.enabled = 1
					ORDER BY m.sort_order ASC, m.model_key ASC`,
				)
				.all() as { modelKey: string }[]
		).map((row) => row.modelKey);
	}

	#providerRows(): ProviderRow[] {
		return this.#db
			.prepare(
				`SELECT id, kind, builtin_id AS builtinId, name, api, base_url AS baseUrl,
				 api_key AS apiKey, enabled, created_at AS createdAt, updated_at AS updatedAt
				 FROM providers ORDER BY created_at ASC, id ASC`,
			)
			.all() as ProviderRow[];
	}

	#providerRow(id: string): ProviderRow | undefined {
		return this.#db
			.prepare(
				`SELECT id, kind, builtin_id AS builtinId, name, api, base_url AS baseUrl,
				 api_key AS apiKey, enabled, created_at AS createdAt, updated_at AS updatedAt
				 FROM providers WHERE id = ?`,
			)
			.get(id) as ProviderRow | undefined;
	}

	#modelRows(): ModelRow[] {
		return this.#db
			.prepare(
				`SELECT model_key AS modelKey, provider_id AS providerId, model_id AS modelId,
				 display_name AS displayName, api, supports_images AS supportsImages, reasoning,
				 supported_thinking_levels AS supportedThinkingLevels,
				 default_thinking_level AS defaultThinkingLevel,
				 context_window AS contextWindow, max_tokens AS maxTokens, enabled, sort_order AS sortOrder
				 FROM catalog_models ORDER BY sort_order ASC, model_key ASC`,
			)
			.all() as ModelRow[];
	}

	#modelRow(modelKey: string): ModelRow | undefined {
		return this.#db
			.prepare(
				`SELECT model_key AS modelKey, provider_id AS providerId, model_id AS modelId,
				 display_name AS displayName, api, supports_images AS supportsImages, reasoning,
				 supported_thinking_levels AS supportedThinkingLevels,
				 default_thinking_level AS defaultThinkingLevel,
				 context_window AS contextWindow, max_tokens AS maxTokens, enabled, sort_order AS sortOrder
				 FROM catalog_models WHERE model_key = ?`,
			)
			.get(modelKey) as ModelRow | undefined;
	}

	#userPolicyRow(username: ManagedUser): { defaultModelKey: string | null } | undefined {
		return this.#db
			.prepare("SELECT default_model_key AS defaultModelKey FROM user_model_policy WHERE username = ?")
			.get(username) as { defaultModelKey: string | null } | undefined;
	}

	#userAllowedKeys(username: ManagedUser): string[] {
		return (
			this.#db
				.prepare("SELECT model_key AS modelKey FROM user_allowed_models WHERE username = ? ORDER BY model_key ASC")
				.all(username) as { modelKey: string }[]
		).map((row) => row.modelKey);
	}
}

function toAdminModelView(row: ModelRow): AdminModelView {
	let levels: ThinkingLevel[] = ["off"];
	try {
		const parsed = JSON.parse(row.supportedThinkingLevels) as unknown;
		if (Array.isArray(parsed) && parsed.length > 0) levels = parsed as ThinkingLevel[];
	} catch {
		// Fall back to off if malformed.
	}
	return {
		modelKey: row.modelKey,
		providerId: row.providerId,
		modelId: row.modelId,
		displayName: row.displayName,
		api: row.api,
		supportsImages: row.supportsImages === 1,
		reasoning: row.reasoning === 1,
		supportedThinkingLevels: levels,
		defaultThinkingLevel: row.defaultThinkingLevel,
		contextWindow: row.contextWindow,
		maxTokens: row.maxTokens,
		enabled: row.enabled === 1,
		sortOrder: row.sortOrder,
	};
}
