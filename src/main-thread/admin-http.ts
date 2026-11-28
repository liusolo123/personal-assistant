// Handles assistant-only admin console endpoints and pushes effective policies to isolated backends (ADR 0024).
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import {
	type AdminModelStore,
	type DefaultModelConflictUser,
	type ManagedUser,
	managedUsers,
} from "./admin-model-store.ts";
import {
	allThinkingLevels,
	type BootstrapModelInfo,
	defaultThinkingFor,
	type EffectiveModelConfig,
	type EffectiveProviderConfig,
	isThinkingLevelList,
	listBuiltinCatalog,
	probeProviderConnection,
	type ThinkingLevel,
	validBaseUrl,
	validCustomApi,
	validModelId,
	validProviderId,
	validThinkingLevel,
} from "./model-policy.ts";
import type { SharedWebAuthStore } from "./shared-web-auth-store.ts";

const maxAdminBodyBytes = 128 * 1024;

export class AdminControlPlane {
	readonly #authStore: SharedWebAuthStore;
	readonly #adminStore: AdminModelStore;
	readonly #backends: ReadonlyMap<string, string>;
	readonly #onUserRevoked: ((username: string) => void) | undefined;
	readonly #pushedVersions = new Map<ManagedUser, number>();
	#retryTimer: NodeJS.Timeout | undefined;
	#bootstrapping: Promise<void> | undefined;
	#syncing: Promise<void> | undefined;
	#bootstrapAttempted = false;
	#closed = false;

	constructor(
		authStore: SharedWebAuthStore,
		adminStore: AdminModelStore,
		backends: ReadonlyMap<string, string>,
		onUserRevoked?: (username: string) => void,
	) {
		this.#authStore = authStore;
		this.#adminStore = adminStore;
		this.#backends = backends;
		this.#onUserRevoked = onUserRevoked;
	}

	start(): void {
		void this.bootstrapAndSync();
	}

	close(): void {
		this.#closed = true;
		if (this.#retryTimer) clearTimeout(this.#retryTimer);
		this.#retryTimer = undefined;
	}

	async bootstrapAndSync(): Promise<void> {
		if (this.#closed) return;
		if (this.#bootstrapping) return this.#bootstrapping;
		this.#bootstrapping = (async () => {
			if (!this.#adminStore.isInitialized() && !this.#bootstrapAttempted) {
				const assistantSocket = this.#backends.get("assistant");
				if (assistantSocket) {
					const res = await backendRequest<{ info?: BootstrapModelInfo | null }>(
						assistantSocket,
						"GET",
						"/_internal/bootstrap-model",
					);
					if (res.ok) {
						this.#bootstrapAttempted = true;
						if (res.data?.info) {
							this.#adminStore.bootstrap(res.data.info);
						}
					}
				}
			}
			await this.syncAll();
		})().finally(() => {
			this.#bootstrapping = undefined;
		});
		return this.#bootstrapping;
	}

	async ensureSynced(username: string): Promise<void> {
		if (this.#closed || !isManagedUser(username)) return;
		if (!this.#adminStore.isInitialized()) {
			await this.bootstrapAndSync();
			return;
		}
		if (this.#pushedVersions.get(username) === this.#adminStore.version()) return;
		await this.#syncUser(username);
	}

	async syncAll(): Promise<void> {
		if (this.#closed) return;
		if (this.#syncing) return this.#syncing;
		this.#syncing = (async () => {
			for (const username of managedUsers) {
				await this.#syncUser(username);
			}
		})().finally(() => {
			this.#syncing = undefined;
		});
		return this.#syncing;
	}

	async #syncUser(username: ManagedUser): Promise<boolean> {
		const socket = this.#backends.get(username);
		if (!socket) return true;
		const policy = this.#adminStore.effectivePolicy(username);
		const res = await backendRequest<{ ok?: boolean; version?: number }>(
			socket,
			"PUT",
			"/_internal/model-policy",
			policy,
		);
		if (res.ok) {
			this.#pushedVersions.set(username, policy.version);
			return true;
		}
		this.#scheduleRetry();
		return false;
	}

	#scheduleRetry(): void {
		if (this.#closed || this.#retryTimer) return;
		this.#retryTimer = setTimeout(() => {
			this.#retryTimer = undefined;
			void this.bootstrapAndSync();
		}, 1500).unref();
	}

	async handleRequest(request: IncomingMessage, response: ServerResponse, path: string): Promise<void> {
		const method = request.method ?? "GET";
		if (method === "GET" && path === "/api/admin/overview") {
			await this.bootstrapAndSync();
			const builtinProviders = await listBuiltinCatalog();
			const syncStatus = {
				assistant: this.#pushedVersions.get("assistant") === this.#adminStore.version(),
				lxy: this.#pushedVersions.get("lxy") === this.#adminStore.version(),
			};
			return json(response, 200, {
				builtinProviders,
				...this.#adminStore.overview(),
				accounts: this.#authStore.listAccounts(),
				syncStatus,
			});
		}

		if (method === "POST" && path === "/api/admin/providers") {
			const body = await readAdminBody(request, response);
			if (body === undefined) return;
			if (!isRecord(body)) return json(response, 400, { error: "请求参数格式不正确。" });
			const id = typeof body.id === "string" ? body.id.trim() : "";
			const kind = body.kind === "builtin" || body.kind === "custom" ? body.kind : null;
			const name = typeof body.name === "string" ? body.name.trim() : "";
			const enabled = typeof body.enabled === "boolean" ? body.enabled : true;
			if (!validProviderId(id) || !kind || !name || name.length > 64) {
				return json(response, 400, { error: "请填写有效的供应商标识、类型与名称。" });
			}
			const builtinProviders = await listBuiltinCatalog();
			const builtinProviderId =
				kind === "builtin"
					? typeof body.builtinProviderId === "string" && body.builtinProviderId.trim()
						? body.builtinProviderId.trim()
						: id
					: null;
			if (kind === "builtin" && !builtinProviders.some((item) => item.id === builtinProviderId)) {
				return json(response, 400, { error: "所选 Pi 内置供应商不存在。" });
			}
			const rawApi = typeof body.api === "string" ? body.api.trim() : "";
			const api =
				kind === "custom"
					? validCustomApi(rawApi)
						? rawApi
						: null
					: rawApi
						? validCustomApi(rawApi)
							? rawApi
							: null
						: null;
			if (kind === "custom" && !api) {
				return json(response, 400, { error: "请选择自定义供应商接口协议。" });
			}
			if (kind === "builtin" && rawApi && !api) {
				return json(response, 400, { error: "不支持的接口协议类型。" });
			}
			const rawBaseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
			const baseUrl = rawBaseUrl ? (validBaseUrl(rawBaseUrl) ? rawBaseUrl : "invalid") : null;
			if (baseUrl === "invalid" || (kind === "custom" && !baseUrl)) {
				return json(response, 400, { error: "请填写有效的 HTTPS（或本地回环）接口地址。" });
			}
			const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : undefined;
			const isNewOrReplacingKey = !this.#adminStore.hasProvider(id) || Boolean(apiKey);
			if (isNewOrReplacingKey) {
				if (!(await this.#verifyAdminPassword(body.confirmPassword))) {
					return json(response, 403, { error: "管理员当前密码验证失败，未保存密钥变更。" });
				}
			}
			const replacementDefaults = parseReplacementDefaults(body.replacementDefaults);
			const outcome = this.#adminStore.upsertProvider({
				id,
				kind,
				builtinProviderId,
				name,
				api,
				baseUrl,
				apiKey,
				enabled,
				replacementDefaults,
			});
			return this.#finishMutation(response, outcome);
		}

		const providerMatch = /^\/api\/admin\/providers\/([a-z0-9][a-z0-9_-]{0,63})(?:\/(test))?$/.exec(path);
		if (providerMatch) {
			const [, providerId, action] = providerMatch;
			if (method === "DELETE" && !action) {
				const body = await readOptionalAdminBody(request, response);
				if (body === "invalid") return;
				const replacementDefaults = isRecord(body) ? parseReplacementDefaults(body.replacementDefaults) : undefined;
				const outcome = this.#adminStore.deleteProvider(providerId, replacementDefaults);
				return this.#finishMutation(response, outcome);
			}
			if (method === "POST" && action === "test") {
				const body = await readOptionalAdminBody(request, response);
				if (body === "invalid") return;
				const overrides = isRecord(body) ? body : {};
				const kind = overrides.kind === "builtin" || overrides.kind === "custom" ? overrides.kind : undefined;
				const rawBaseUrl = typeof overrides.baseUrl === "string" ? overrides.baseUrl.trim() : undefined;
				if (rawBaseUrl && !validBaseUrl(rawBaseUrl)) {
					return json(response, 400, { error: "接口地址格式不正确。" });
				}
				const rawApi = typeof overrides.api === "string" ? overrides.api.trim() : undefined;
				if (rawApi && !validCustomApi(rawApi)) {
					return json(response, 400, { error: "不支持的接口协议类型。" });
				}
				const provider = this.#adminStore.providerConfigForTest(providerId, {
					kind,
					builtinProviderId:
						typeof overrides.builtinProviderId === "string" ? overrides.builtinProviderId.trim() : undefined,
					api: rawApi,
					baseUrl: rawBaseUrl,
					apiKey: typeof overrides.apiKey === "string" ? overrides.apiKey.trim() : undefined,
				});
				if (!provider) {
					return json(response, 400, { error: "请先提供有效的供应商配置与 API 密钥再测试连接。" });
				}
				const model = await this.#resolveTestModel(
					provider,
					typeof overrides.modelId === "string" ? overrides.modelId.trim() : undefined,
				);
				if (!model) {
					return json(response, 400, { error: "该供应商尚无可测试的模型，请先添加一个模型条目或指定模型 ID。" });
				}
				const probe = await probeProviderConnection({ provider, model });
				return json(response, 200, probe);
			}
		}

		if (method === "POST" && path === "/api/admin/models") {
			const body = await readAdminBody(request, response);
			if (body === undefined) return;
			if (!isRecord(body)) return json(response, 400, { error: "请求参数格式不正确。" });
			const providerId = typeof body.providerId === "string" ? body.providerId.trim() : "";
			const modelId = typeof body.modelId === "string" ? body.modelId.trim() : "";
			if (!validProviderId(providerId) || !validModelId(modelId)) {
				return json(response, 400, { error: "请填写有效的供应商标识与模型 ID。" });
			}
			const overview = this.#adminStore.overview();
			const provider = overview.providers.find((item) => item.id === providerId);
			if (!provider) return json(response, 404, { error: "所属供应商不存在。" });
			const builtinCatalog = await listBuiltinCatalog();
			const builtinModel =
				provider.kind === "builtin"
					? builtinCatalog
							.find((entry) => entry.id === (provider.builtinProviderId ?? provider.id))
							?.models.find((item) => item.id === modelId)
					: undefined;
			const displayName =
				typeof body.displayName === "string" && body.displayName.trim()
					? body.displayName.trim()
					: (builtinModel?.name ?? modelId);
			if (displayName.length > 80) return json(response, 400, { error: "模型显示名称不能超过 80 个字符。" });
			const rawApi = typeof body.api === "string" ? body.api.trim() : "";
			const api = rawApi ? (validCustomApi(rawApi) ? rawApi : "invalid") : (builtinModel?.api ?? null);
			if (api === "invalid") return json(response, 400, { error: "不支持的接口协议类型。" });
			const supportsImages =
				typeof body.supportsImages === "boolean" ? body.supportsImages : (builtinModel?.supportsImages ?? false);
			const reasoning = typeof body.reasoning === "boolean" ? body.reasoning : (builtinModel?.reasoning ?? false);
			const supportedThinkingLevels = !reasoning
				? (["off"] as ThinkingLevel[])
				: isThinkingLevelList(body.supportedThinkingLevels)
					? body.supportedThinkingLevels
					: (builtinModel?.supportedThinkingLevels ?? [...allThinkingLevels]);
			const defaultThinkingLevel = !reasoning
				? "off"
				: validThinkingLevel(body.defaultThinkingLevel) &&
						supportedThinkingLevels.includes(body.defaultThinkingLevel)
					? body.defaultThinkingLevel
					: defaultThinkingFor(true, supportedThinkingLevels);
			const contextWindow =
				typeof body.contextWindow === "number" && Number.isInteger(body.contextWindow) && body.contextWindow > 0
					? body.contextWindow
					: (builtinModel?.contextWindow ?? 128_000);
			const maxTokens =
				typeof body.maxTokens === "number" && Number.isInteger(body.maxTokens) && body.maxTokens > 0
					? body.maxTokens
					: (builtinModel?.maxTokens ?? 16_384);
			const enabled = typeof body.enabled === "boolean" ? body.enabled : true;
			const sortOrder = typeof body.sortOrder === "number" && Number.isInteger(body.sortOrder) ? body.sortOrder : 0;
			const replacementDefaults = parseReplacementDefaults(body.replacementDefaults);
			const outcome = this.#adminStore.upsertModel({
				providerId,
				modelId,
				displayName,
				api,
				supportsImages,
				reasoning,
				supportedThinkingLevels,
				defaultThinkingLevel,
				contextWindow,
				maxTokens,
				enabled,
				sortOrder,
				replacementDefaults,
			});
			return this.#finishMutation(response, outcome);
		}

		if (method === "POST" && path === "/api/admin/models/delete") {
			const body = await readAdminBody(request, response);
			if (body === undefined) return;
			if (!isRecord(body) || typeof body.modelKey !== "string" || !body.modelKey.trim()) {
				return json(response, 400, { error: "缺少待删除的模型标识。" });
			}
			const replacementDefaults = parseReplacementDefaults(body.replacementDefaults);
			const outcome = this.#adminStore.deleteModel(body.modelKey.trim(), replacementDefaults);
			return this.#finishMutation(response, outcome);
		}

		const userMatch = /^\/api\/admin\/users\/(assistant|lxy)\/(models|access|password)$/.exec(path);
		if (method === "POST" && userMatch) {
			const username = userMatch[1] as ManagedUser;
			const action = userMatch[2];
			const body = await readAdminBody(request, response);
			if (body === undefined) return;
			if (!isRecord(body)) return json(response, 400, { error: "请求参数格式不正确。" });

			if (action === "models") {
				if (
					!Array.isArray(body.allowedModelKeys) ||
					!body.allowedModelKeys.every((item) => typeof item === "string") ||
					(body.defaultModelKey !== null && typeof body.defaultModelKey !== "string")
				) {
					return json(response, 400, { error: "请提供有效的可用模型列表与默认模型。" });
				}
				const outcome = this.#adminStore.setUserModels(username, body.allowedModelKeys, body.defaultModelKey);
				if (outcome.kind === "saved") {
					await this.#syncUser(username);
					return json(response, 200, { ok: true, ...this.#adminStore.overview() });
				}
				return json(response, 400, { error: outcome.kind === "invalid" ? outcome.error : "保存失败。" });
			}

			if (!(await this.#verifyAdminPassword(body.confirmPassword))) {
				return json(response, 403, { error: "管理员当前密码验证失败。" });
			}

			if (action === "access") {
				if (username === "assistant") {
					return json(response, 400, { error: "不能停用管理员自身账号。" });
				}
				if (body.mode !== "enable" && body.mode !== "disable") {
					return json(response, 400, { error: "请指定启用或停用。" });
				}
				this.#authStore.setAccess(username, body.mode);
				if (body.mode === "disable") this.#onUserRevoked?.(username);
				return json(response, 200, { ok: true, accounts: this.#authStore.listAccounts() });
			}

			const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";
			if (!validPasswordStrength(newPassword)) {
				return json(response, 400, { error: "新密码须至少 9 个字符，包含字母和数字，且不超过 1024 字节。" });
			}
			await this.#authStore.setPassword(username, newPassword);
			this.#onUserRevoked?.(username);
			return json(response, 200, { ok: true, selfRevoked: username === "assistant" });
		}

		json(response, 404, { error: "管理接口不存在。" });
	}

	async #finishMutation(
		response: ServerResponse,
		outcome:
			| { kind: "saved" }
			| { kind: "missing"; error: string }
			| { kind: "invalid"; error: string }
			| { kind: "default_in_use"; affectedUsers: DefaultModelConflictUser[] },
	): Promise<void> {
		if (outcome.kind === "missing") return json(response, 404, { error: outcome.error });
		if (outcome.kind === "invalid") return json(response, 400, { error: outcome.error });
		if (outcome.kind === "default_in_use") {
			return json(response, 409, {
				code: "default_model_in_use",
				affectedUsers: outcome.affectedUsers,
				error: "以下用户的默认模型正在使用受影响模型，请为其选择新的默认模型后再确认操作。",
			});
		}
		await this.syncAll();
		return json(response, 200, { ok: true, ...this.#adminStore.overview() });
	}

	async #verifyAdminPassword(candidate: unknown): Promise<boolean> {
		if (typeof candidate !== "string" || !candidate || Buffer.byteLength(candidate) > 1024) return false;
		return this.#authStore.verifyPassword("assistant", candidate);
	}

	async #resolveTestModel(
		provider: EffectiveProviderConfig,
		requestedModelId?: string,
	): Promise<EffectiveModelConfig | undefined> {
		const overview = this.#adminStore.overview();
		const catalogMatch = overview.models.find(
			(item) =>
				item.providerId === provider.id && (requestedModelId ? item.modelId === requestedModelId : item.enabled),
		);
		if (catalogMatch) {
			return {
				modelKey: catalogMatch.modelKey,
				providerId: provider.id,
				providerKind: provider.kind,
				...(provider.builtinProviderId ? { builtinProviderId: provider.builtinProviderId } : {}),
				modelId: catalogMatch.modelId,
				displayName: catalogMatch.displayName,
				...(catalogMatch.api ? { api: catalogMatch.api } : provider.api ? { api: provider.api } : {}),
				...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
				supportsImages: catalogMatch.supportsImages,
				reasoning: catalogMatch.reasoning,
				supportedThinkingLevels: catalogMatch.supportedThinkingLevels,
				defaultThinkingLevel: catalogMatch.defaultThinkingLevel,
				contextWindow: catalogMatch.contextWindow,
				maxTokens: catalogMatch.maxTokens,
			};
		}
		if (provider.kind === "builtin") {
			const builtinCatalog = await listBuiltinCatalog();
			const builtinProvider = builtinCatalog.find((item) => item.id === (provider.builtinProviderId ?? provider.id));
			const builtinModel = requestedModelId
				? builtinProvider?.models.find((item) => item.id === requestedModelId)
				: builtinProvider?.models[0];
			if (builtinModel) {
				return {
					modelKey: `${provider.id}/${builtinModel.id}`,
					providerId: provider.id,
					providerKind: "builtin",
					builtinProviderId: provider.builtinProviderId ?? provider.id,
					modelId: builtinModel.id,
					displayName: builtinModel.name,
					api: builtinModel.api,
					...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
					supportsImages: builtinModel.supportsImages,
					reasoning: builtinModel.reasoning,
					supportedThinkingLevels: builtinModel.supportedThinkingLevels,
					defaultThinkingLevel: builtinModel.defaultThinkingLevel,
					contextWindow: builtinModel.contextWindow,
					maxTokens: builtinModel.maxTokens,
				};
			}
		}
		if (requestedModelId && validModelId(requestedModelId)) {
			return {
				modelKey: `${provider.id}/${requestedModelId}`,
				providerId: provider.id,
				providerKind: provider.kind,
				...(provider.builtinProviderId ? { builtinProviderId: provider.builtinProviderId } : {}),
				modelId: requestedModelId,
				displayName: requestedModelId,
				...(provider.api ? { api: provider.api } : {}),
				...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
				supportsImages: false,
				reasoning: false,
				supportedThinkingLevels: ["off"],
				defaultThinkingLevel: "off",
				contextWindow: 128_000,
				maxTokens: 16_384,
			};
		}
		return undefined;
	}
}

function isManagedUser(username: string): username is ManagedUser {
	return username === "assistant" || username === "lxy";
}

function validPasswordStrength(password: string): boolean {
	return (
		password.length >= 9 && Buffer.byteLength(password) <= 1024 && /[A-Za-z]/.test(password) && /[0-9]/.test(password)
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseReplacementDefaults(value: unknown): Record<string, string | null> | undefined {
	if (!isRecord(value)) return undefined;
	const result: Record<string, string | null> = {};
	for (const [key, item] of Object.entries(value)) {
		if (!isManagedUser(key)) continue;
		if (item === null || typeof item === "string") result[key] = item;
	}
	return Object.keys(result).length ? result : undefined;
}

async function readAdminBody(request: IncomingMessage, response: ServerResponse): Promise<unknown> {
	if (request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
		json(response, 415, { error: "expected application/json" });
		return undefined;
	}
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const part of request.iterator({ destroyOnReturn: false })) {
		const chunk = part as Buffer;
		size += chunk.length;
		if (size > maxAdminBodyBytes) {
			request.resume();
			json(response, 413, { error: "请求体过大。" });
			return undefined;
		}
		chunks.push(chunk);
	}
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
	} catch {
		json(response, 400, { error: "无效的 JSON 请求体。" });
		return undefined;
	}
}

async function readOptionalAdminBody(request: IncomingMessage, response: ServerResponse): Promise<unknown | "invalid"> {
	if (!request.headers["content-type"] && !request.headers["content-length"]) {
		return undefined;
	}
	const body = await readAdminBody(request, response);
	return body === undefined ? "invalid" : body;
}

function backendRequest<T>(
	socketPath: string,
	method: "GET" | "PUT",
	path: string,
	body?: object,
): Promise<{ ok: boolean; status: number; data?: T }> {
	return new Promise((resolve) => {
		const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
		const req = httpRequest(
			{
				socketPath,
				path,
				method,
				agent: false,
				timeout: 5000,
				headers: payload
					? {
							"content-type": "application/json",
							"content-length": String(payload.byteLength),
						}
					: undefined,
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.on("end", () => {
					const status = res.statusCode ?? 500;
					let parsed: T | undefined;
					try {
						parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
					} catch {
						// Ignore non-JSON error payloads.
					}
					resolve({ ok: status >= 200 && status < 300, status, data: parsed });
				});
			},
		);
		req.on("timeout", () => {
			req.destroy();
			resolve({ ok: false, status: 504 });
		});
		req.on("error", () => resolve({ ok: false, status: 503 }));
		if (payload) req.end(payload);
		else req.end();
	});
}

function json(response: ServerResponse, status: number, data: object): void {
	response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
	response.end(JSON.stringify(data));
}
