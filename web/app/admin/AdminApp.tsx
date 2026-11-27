import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { thinkingLabel } from "../chat/Composer.tsx";
import type { ThinkingLevel } from "../chat/types.ts";
import { apiProbe, apiRequest } from "../shared/session.ts";
import "./admin.css";
import type {
	AdminModelView,
	AdminOverviewResponse,
	AdminProviderView,
	AdminUserPolicyView,
	DefaultModelConflictUser,
} from "./types.ts";

const thinkingLevels: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const customApis = [
	{ value: "openai-completions", label: "OpenAI Chat Completions" },
	{ value: "openai-responses", label: "OpenAI Responses" },
	{ value: "anthropic-messages", label: "Anthropic Messages" },
	{ value: "google-generative-ai", label: "Google Generative AI" },
] as const;

type ProviderModalState = null | {
	mode: "create" | "edit";
	id: string;
	kind: "builtin" | "custom";
	builtinProviderId: string;
	name: string;
	api: string;
	baseUrl: string;
	apiKey: string;
	enabled: boolean;
	confirmPassword: string;
	hasApiKey: boolean;
};

type ModelModalState = null | {
	mode: "create" | "edit";
	providerId: string;
	modelId: string;
	displayName: string;
	api: string;
	supportsImages: boolean;
	reasoning: boolean;
	supportedThinkingLevels: ThinkingLevel[];
	defaultThinkingLevel: ThinkingLevel;
	contextWindow: number;
	maxTokens: number;
	enabled: boolean;
	sortOrder: number;
};

type AccountModalState =
	| null
	| {
			kind: "access";
			username: "lxy";
			mode: "enable" | "disable";
			confirmPassword: string;
	  }
	| {
			kind: "password";
			username: "assistant" | "lxy";
			newPassword: string;
			confirmPassword: string;
	  };

type ConflictState = {
	affectedUsers: DefaultModelConflictUser[];
	choices: Record<string, string | null>;
	retry: (replacementDefaults: Record<string, string | null>) => Promise<void>;
};

export function AdminApp({ isAdmin }: { isAdmin: boolean }) {
	const [overview, setOverview] = useState<AdminOverviewResponse | null>(null);
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState("");
	const [banner, setBanner] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
	const [busyKey, setBusyKey] = useState<string | null>(null);

	const [providerModal, setProviderModal] = useState<ProviderModalState>(null);
	const [providerError, setProviderError] = useState("");
	const [modelModal, setModelModal] = useState<ModelModalState>(null);
	const [modelError, setModelError] = useState("");
	const [accountModal, setAccountModal] = useState<AccountModalState>(null);
	const [accountError, setAccountError] = useState("");
	const [conflict, setConflict] = useState<ConflictState | null>(null);
	const [conflictError, setConflictError] = useState("");
	const [probeByProvider, setProbeByProvider] = useState<Record<string, { ok: boolean; text: string }>>({});

	const [userDrafts, setUserDrafts] = useState<
		Record<"assistant" | "lxy", { allowedModelKeys: string[]; defaultModelKey: string | null }>
	>({
		assistant: { allowedModelKeys: [], defaultModelKey: null },
		lxy: { allowedModelKeys: [], defaultModelKey: null },
	});
	const [userStatus, setUserStatus] = useState<
		Record<"assistant" | "lxy", { tone: "ok" | "error"; text: string } | null>
	>({
		assistant: null,
		lxy: null,
	});

	const providerDialogRef = useRef<HTMLDialogElement>(null);
	const modelDialogRef = useRef<HTMLDialogElement>(null);
	const accountDialogRef = useRef<HTMLDialogElement>(null);
	const conflictDialogRef = useRef<HTMLDialogElement>(null);

	const syncUserDrafts = useCallback((users: AdminUserPolicyView[], activeKeys: ReadonlySet<string>) => {
		const next: Record<"assistant" | "lxy", { allowedModelKeys: string[]; defaultModelKey: string | null }> = {
			assistant: { allowedModelKeys: [], defaultModelKey: null },
			lxy: { allowedModelKeys: [], defaultModelKey: null },
		};
		for (const user of users) {
			const allowedModelKeys = user.allowedModelKeys.filter((key) => activeKeys.has(key));
			const defaultModelKey =
				user.defaultModelKey && allowedModelKeys.includes(user.defaultModelKey)
					? user.defaultModelKey
					: (allowedModelKeys[0] ?? null);
			next[user.username] = { allowedModelKeys, defaultModelKey };
		}
		setUserDrafts(next);
	}, []);

	const loadOverview = useCallback(async () => {
		if (!isAdmin) {
			setLoading(false);
			return;
		}
		setLoading(true);
		setLoadError("");
		try {
			const res = await apiRequest<AdminOverviewResponse & { error?: string }>("/api/admin/overview");
			if (!res.ok) {
				setLoadError(res.data.error ?? "无法加载管理后台配置。");
				return;
			}
			setOverview(res.data);
			syncUserDrafts(res.data.users, activeModelKeySet(res.data.providers, res.data.models));
		} catch (error) {
			setLoadError(error instanceof Error ? error.message : "无法加载管理后台配置。");
		} finally {
			setLoading(false);
		}
	}, [isAdmin, syncUserDrafts]);

	useEffect(() => {
		void loadOverview();
	}, [loadOverview]);

	useEffect(() => {
		syncDialog(providerDialogRef.current, Boolean(providerModal));
	}, [providerModal]);

	useEffect(() => {
		syncDialog(modelDialogRef.current, Boolean(modelModal));
	}, [modelModal]);

	useEffect(() => {
		syncDialog(accountDialogRef.current, Boolean(accountModal));
	}, [accountModal]);

	useEffect(() => {
		syncDialog(conflictDialogRef.current, Boolean(conflict));
	}, [conflict]);

	const activeCatalogModels = useMemo(() => {
		if (!overview) return [];
		const enabledProviders = new Set(overview.providers.filter((p) => p.enabled).map((p) => p.id));
		return overview.models.filter((m) => m.enabled && enabledProviders.has(m.providerId));
	}, [overview]);

	function applyOverviewUpdate(data: Partial<AdminOverviewResponse>) {
		const nextProviders = data.providers ?? overview?.providers ?? [];
		const nextModels = data.models ?? overview?.models ?? [];
		setOverview((prev) => {
			if (!prev) return prev;
			return {
				...prev,
				...(data.providers ? { providers: data.providers } : {}),
				...(data.models ? { models: data.models } : {}),
				...(data.users ? { users: data.users } : {}),
				...(data.accounts ? { accounts: data.accounts } : {}),
				...(data.syncStatus ? { syncStatus: data.syncStatus } : {}),
			};
		});
		if (data.users) {
			syncUserDrafts(data.users, activeModelKeySet(nextProviders, nextModels));
		}
	}

	function openConflictResolution(
		affectedUsers: DefaultModelConflictUser[],
		retry: (replacementDefaults: Record<string, string | null>) => Promise<void>,
	) {
		const choices: Record<string, string | null> = {};
		for (const item of affectedUsers) {
			choices[item.username] = item.candidateModelKeys[0] ?? null;
		}
		setConflictError("");
		setConflict({ affectedUsers, choices, retry });
	}

	function openCreateProvider() {
		const firstBuiltin = overview?.builtinProviders[0];
		setProviderError("");
		setProviderModal({
			mode: "create",
			id: firstBuiltin?.id ?? "",
			kind: "builtin",
			builtinProviderId: firstBuiltin?.id ?? "",
			name: firstBuiltin?.name ?? "",
			api: "openai-completions",
			baseUrl: "",
			apiKey: "",
			enabled: true,
			confirmPassword: "",
			hasApiKey: false,
		});
	}

	function openEditProvider(provider: AdminProviderView) {
		setProviderError("");
		setProviderModal({
			mode: "edit",
			id: provider.id,
			kind: provider.kind,
			builtinProviderId: provider.builtinProviderId ?? provider.id,
			name: provider.name,
			api: provider.api ?? "openai-completions",
			baseUrl: provider.baseUrl ?? "",
			apiKey: "",
			enabled: provider.enabled,
			confirmPassword: "",
			hasApiKey: provider.hasApiKey,
		});
	}

	async function submitProvider(
		modal: NonNullable<ProviderModalState>,
		replacementDefaults?: Record<string, string | null>,
	) {
		setBusyKey(`provider:${modal.id}`);
		setProviderError("");
		try {
			const res = await apiRequest<
				Partial<AdminOverviewResponse> & {
					code?: string;
					affectedUsers?: DefaultModelConflictUser[];
					error?: string;
				}
			>("/api/admin/providers", {
				id: modal.id.trim(),
				kind: modal.kind,
				builtinProviderId: modal.kind === "builtin" ? modal.builtinProviderId : null,
				name: modal.name.trim(),
				api: modal.kind === "custom" ? modal.api : undefined,
				baseUrl: modal.baseUrl.trim() || undefined,
				apiKey: modal.apiKey.trim() || undefined,
				enabled: modal.enabled,
				...(modal.confirmPassword ? { confirmPassword: modal.confirmPassword } : {}),
				...(replacementDefaults ? { replacementDefaults } : {}),
			});
			if (res.status === 409 && res.data.code === "default_model_in_use" && res.data.affectedUsers) {
				openConflictResolution(res.data.affectedUsers, (nextDefaults) => submitProvider(modal, nextDefaults));
				return;
			}
			if (!res.ok) {
				setProviderError(res.data.error ?? "保存供应商失败。");
				return;
			}
			applyOverviewUpdate(res.data);
			setProviderModal(null);
			setConflict(null);
			setBanner({ tone: "ok", text: `已保存供应商「${modal.name.trim()}」并同步策略。` });
		} catch (error) {
			setProviderError(error instanceof Error ? error.message : "保存供应商失败。");
		} finally {
			setBusyKey(null);
		}
	}

	async function toggleProviderEnabled(
		provider: AdminProviderView,
		replacementDefaults?: Record<string, string | null>,
	) {
		setBusyKey(`provider-toggle:${provider.id}`);
		setBanner(null);
		try {
			const res = await apiRequest<
				Partial<AdminOverviewResponse> & {
					code?: string;
					affectedUsers?: DefaultModelConflictUser[];
					error?: string;
				}
			>("/api/admin/providers", {
				id: provider.id,
				kind: provider.kind,
				builtinProviderId: provider.builtinProviderId,
				name: provider.name,
				api: provider.api ?? undefined,
				baseUrl: provider.baseUrl ?? undefined,
				enabled: !provider.enabled,
				...(replacementDefaults ? { replacementDefaults } : {}),
			});
			if (res.status === 409 && res.data.code === "default_model_in_use" && res.data.affectedUsers) {
				openConflictResolution(res.data.affectedUsers, (nextDefaults) =>
					toggleProviderEnabled(provider, nextDefaults),
				);
				return;
			}
			if (!res.ok) {
				setBanner({ tone: "error", text: res.data.error ?? "更新供应商状态失败。" });
				return;
			}
			applyOverviewUpdate(res.data);
			setConflict(null);
			setBanner({ tone: "ok", text: `已${provider.enabled ? "停用" : "启用"}供应商「${provider.name}」。` });
		} finally {
			setBusyKey(null);
		}
	}

	async function deleteProvider(provider: AdminProviderView, replacementDefaults?: Record<string, string | null>) {
		setBusyKey(`provider-del:${provider.id}`);
		setBanner(null);
		try {
			const res = await apiRequest<
				Partial<AdminOverviewResponse> & {
					code?: string;
					affectedUsers?: DefaultModelConflictUser[];
					error?: string;
				}
			>(
				`/api/admin/providers/${encodeURIComponent(provider.id)}`,
				replacementDefaults ? { replacementDefaults } : undefined,
				"DELETE",
			);
			if (res.status === 409 && res.data.code === "default_model_in_use" && res.data.affectedUsers) {
				openConflictResolution(res.data.affectedUsers, (nextDefaults) => deleteProvider(provider, nextDefaults));
				return;
			}
			if (!res.ok) {
				setBanner({ tone: "error", text: res.data.error ?? "删除供应商失败。" });
				return;
			}
			applyOverviewUpdate(res.data);
			setConflict(null);
			setBanner({ tone: "ok", text: `已删除供应商「${provider.name}」。` });
		} finally {
			setBusyKey(null);
		}
	}

	async function testProvider(provider: AdminProviderView) {
		setBusyKey(`provider-test:${provider.id}`);
		setProbeByProvider((prev) => ({ ...prev, [provider.id]: { ok: true, text: "正在测试连接..." } }));
		try {
			const res = await apiProbe<{ ok: boolean; modelId?: string; latencyMs?: number; error?: string }>(
				`/api/admin/providers/${encodeURIComponent(provider.id)}/test`,
			);
			if (res.ok && res.data.ok) {
				setProbeByProvider((prev) => ({
					...prev,
					[provider.id]: {
						ok: true,
						text: `连接正常（${res.data.modelId ?? ""} · ${res.data.latencyMs ?? 0}ms）`,
					},
				}));
			} else {
				setProbeByProvider((prev) => ({
					...prev,
					[provider.id]: { ok: false, text: res.data.error ?? "测试连接失败。" },
				}));
			}
		} catch (error) {
			setProbeByProvider((prev) => ({
				...prev,
				[provider.id]: { ok: false, text: error instanceof Error ? error.message : "测试连接失败。" },
			}));
		} finally {
			setBusyKey(null);
		}
	}

	function openCreateModel(provider: AdminProviderView) {
		setModelError("");
		const builtin =
			provider.kind === "builtin"
				? overview?.builtinProviders.find((item) => item.id === (provider.builtinProviderId ?? provider.id))
				: undefined;
		const existingIds = new Set(
			(overview?.models ?? []).filter((m) => m.providerId === provider.id).map((m) => m.modelId),
		);
		const firstCandidate = builtin?.models.find((item) => !existingIds.has(item.id)) ?? builtin?.models[0];
		setModelModal({
			mode: "create",
			providerId: provider.id,
			modelId: firstCandidate?.id ?? "",
			displayName: firstCandidate?.name ?? "",
			api: firstCandidate?.api ?? provider.api ?? "openai-completions",
			supportsImages: firstCandidate?.supportsImages ?? false,
			reasoning: firstCandidate?.reasoning ?? false,
			supportedThinkingLevels: firstCandidate?.supportedThinkingLevels ?? ["off"],
			defaultThinkingLevel: firstCandidate?.defaultThinkingLevel ?? "off",
			contextWindow: firstCandidate?.contextWindow ?? 128_000,
			maxTokens: firstCandidate?.maxTokens ?? 16_384,
			enabled: true,
			sortOrder: (overview?.models.length ?? 0) * 10,
		});
	}

	function openEditModel(model: AdminModelView) {
		setModelError("");
		setModelModal({
			mode: "edit",
			providerId: model.providerId,
			modelId: model.modelId,
			displayName: model.displayName,
			api: model.api ?? "openai-completions",
			supportsImages: model.supportsImages,
			reasoning: model.reasoning,
			supportedThinkingLevels: model.supportedThinkingLevels,
			defaultThinkingLevel: model.defaultThinkingLevel,
			contextWindow: model.contextWindow,
			maxTokens: model.maxTokens,
			enabled: model.enabled,
			sortOrder: model.sortOrder,
		});
	}

	async function submitModel(
		modal: NonNullable<ModelModalState>,
		replacementDefaults?: Record<string, string | null>,
	) {
		setBusyKey(`model:${modal.providerId}/${modal.modelId}`);
		setModelError("");
		try {
			const res = await apiRequest<
				Partial<AdminOverviewResponse> & {
					code?: string;
					affectedUsers?: DefaultModelConflictUser[];
					error?: string;
				}
			>("/api/admin/models", {
				providerId: modal.providerId,
				modelId: modal.modelId.trim(),
				displayName: modal.displayName.trim() || modal.modelId.trim(),
				api: modal.api || undefined,
				supportsImages: modal.supportsImages,
				reasoning: modal.reasoning,
				supportedThinkingLevels: modal.reasoning ? modal.supportedThinkingLevels : ["off"],
				defaultThinkingLevel: modal.reasoning ? modal.defaultThinkingLevel : "off",
				contextWindow: modal.contextWindow,
				maxTokens: modal.maxTokens,
				enabled: modal.enabled,
				sortOrder: modal.sortOrder,
				...(replacementDefaults ? { replacementDefaults } : {}),
			});
			if (res.status === 409 && res.data.code === "default_model_in_use" && res.data.affectedUsers) {
				openConflictResolution(res.data.affectedUsers, (nextDefaults) => submitModel(modal, nextDefaults));
				return;
			}
			if (!res.ok) {
				setModelError(res.data.error ?? "保存模型失败。");
				return;
			}
			applyOverviewUpdate(res.data);
			setModelModal(null);
			setConflict(null);
			setBanner({ tone: "ok", text: `已保存模型「${modal.displayName.trim() || modal.modelId.trim()}」。` });
		} catch (error) {
			setModelError(error instanceof Error ? error.message : "保存模型失败。");
		} finally {
			setBusyKey(null);
		}
	}

	async function toggleModelEnabled(model: AdminModelView, replacementDefaults?: Record<string, string | null>) {
		setBusyKey(`model-toggle:${model.modelKey}`);
		setBanner(null);
		try {
			const res = await apiRequest<
				Partial<AdminOverviewResponse> & {
					code?: string;
					affectedUsers?: DefaultModelConflictUser[];
					error?: string;
				}
			>("/api/admin/models", {
				providerId: model.providerId,
				modelId: model.modelId,
				displayName: model.displayName,
				api: model.api ?? undefined,
				supportsImages: model.supportsImages,
				reasoning: model.reasoning,
				supportedThinkingLevels: model.supportedThinkingLevels,
				defaultThinkingLevel: model.defaultThinkingLevel,
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
				enabled: !model.enabled,
				sortOrder: model.sortOrder,
				...(replacementDefaults ? { replacementDefaults } : {}),
			});
			if (res.status === 409 && res.data.code === "default_model_in_use" && res.data.affectedUsers) {
				openConflictResolution(res.data.affectedUsers, (nextDefaults) => toggleModelEnabled(model, nextDefaults));
				return;
			}
			if (!res.ok) {
				setBanner({ tone: "error", text: res.data.error ?? "更新模型状态失败。" });
				return;
			}
			applyOverviewUpdate(res.data);
			setConflict(null);
			setBanner({ tone: "ok", text: `已${model.enabled ? "停用" : "启用"}模型「${model.displayName}」。` });
		} finally {
			setBusyKey(null);
		}
	}

	async function deleteModel(model: AdminModelView, replacementDefaults?: Record<string, string | null>) {
		setBusyKey(`model-del:${model.modelKey}`);
		setBanner(null);
		try {
			const res = await apiRequest<
				Partial<AdminOverviewResponse> & {
					code?: string;
					affectedUsers?: DefaultModelConflictUser[];
					error?: string;
				}
			>("/api/admin/models/delete", {
				modelKey: model.modelKey,
				...(replacementDefaults ? { replacementDefaults } : {}),
			});
			if (res.status === 409 && res.data.code === "default_model_in_use" && res.data.affectedUsers) {
				openConflictResolution(res.data.affectedUsers, (nextDefaults) => deleteModel(model, nextDefaults));
				return;
			}
			if (!res.ok) {
				setBanner({ tone: "error", text: res.data.error ?? "删除模型失败。" });
				return;
			}
			applyOverviewUpdate(res.data);
			setConflict(null);
			setBanner({ tone: "ok", text: `已删除模型「${model.displayName}」。` });
		} finally {
			setBusyKey(null);
		}
	}

	async function saveUserModels(username: "assistant" | "lxy") {
		const draft = userDrafts[username];
		const activeKeys = new Set(activeCatalogModels.map((item) => item.modelKey));
		const allowedModelKeys = draft.allowedModelKeys.filter((key) => activeKeys.has(key));
		const defaultModelKey =
			allowedModelKeys.length === 0
				? null
				: draft.defaultModelKey && allowedModelKeys.includes(draft.defaultModelKey)
					? draft.defaultModelKey
					: allowedModelKeys[0];
		setBusyKey(`user-models:${username}`);
		setBanner(null);
		setUserStatus((prev) => ({ ...prev, [username]: null }));
		try {
			const res = await apiRequest<Partial<AdminOverviewResponse> & { error?: string }>(
				`/api/admin/users/${username}/models`,
				{ allowedModelKeys, defaultModelKey },
			);
			if (!res.ok) {
				const text = res.data.error ?? "保存用户模型策略失败。";
				setBanner({ tone: "error", text });
				setUserStatus((prev) => ({ ...prev, [username]: { tone: "error", text } }));
				return;
			}
			applyOverviewUpdate(res.data);
			const text = `已更新 ${username} 的可用模型并热下发生效。`;
			setBanner({ tone: "ok", text });
			setUserStatus((prev) => ({ ...prev, [username]: { tone: "ok", text } }));
		} catch (error) {
			const text = error instanceof Error ? error.message : "保存用户模型策略失败。";
			setBanner({ tone: "error", text });
			setUserStatus((prev) => ({ ...prev, [username]: { tone: "error", text } }));
		} finally {
			setBusyKey(null);
		}
	}

	async function handleAccountSubmit(event: FormEvent) {
		event.preventDefault();
		if (!accountModal) return;
		setBusyKey(`account:${accountModal.username}`);
		setAccountError("");
		try {
			if (accountModal.kind === "access") {
				const res = await apiRequest<Partial<AdminOverviewResponse> & { error?: string }>(
					`/api/admin/users/${accountModal.username}/access`,
					{
						mode: accountModal.mode,
						confirmPassword: accountModal.confirmPassword,
					},
				);
				if (!res.ok) {
					setAccountError(res.data.error ?? "修改账号状态失败。");
					return;
				}
				applyOverviewUpdate(res.data);
				setBanner({
					tone: "ok",
					text: `已${accountModal.mode === "enable" ? "启用" : "停用"}账号 ${accountModal.username}。`,
				});
				setAccountModal(null);
			} else {
				const res = await apiRequest<{ ok?: boolean; selfRevoked?: boolean; error?: string }>(
					`/api/admin/users/${accountModal.username}/password`,
					{
						newPassword: accountModal.newPassword,
						confirmPassword: accountModal.confirmPassword,
					},
				);
				if (!res.ok) {
					setAccountError(res.data.error ?? "重置密码失败。");
					return;
				}
				const target = accountModal.username;
				setAccountModal(null);
				if (res.data.selfRevoked) {
					window.location.href = "/login?next=/admin";
					return;
				}
				setBanner({ tone: "ok", text: `已重置 ${target} 的登录密码并吊销其现有登录会话。` });
			}
		} catch (error) {
			setAccountError(error instanceof Error ? error.message : "操作失败。");
		} finally {
			setBusyKey(null);
		}
	}

	if (!isAdmin) {
		return (
			<div className="admin-shell">
				<main className="page-main admin-page" aria-label="管理后台">
					<div className="admin-banner" data-tone="error">
						仅管理员（assistant）可访问管理后台。
					</div>
				</main>
			</div>
		);
	}

	const modalProvider = modelModal ? overview?.providers.find((item) => item.id === modelModal.providerId) : undefined;
	const modalBuiltinProvider =
		modalProvider?.kind === "builtin"
			? overview?.builtinProviders.find((item) => item.id === (modalProvider.builtinProviderId ?? modalProvider.id))
			: undefined;

	return (
		<div className="admin-shell">
			<main className="page-main admin-page" aria-label="管理后台">
				<header className="admin-header">
					<p>统一管理模型供应商、用户可用模型与已有账号状态（热下发即时生效）</p>
					{overview && (
						<div className="admin-actions">
							<span className="admin-badge" data-tone={overview.syncStatus.assistant ? "ok" : "warn"}>
								assistant：{overview.syncStatus.assistant ? "已同步" : "待同步"}
							</span>
							<span className="admin-badge" data-tone={overview.syncStatus.lxy ? "ok" : "warn"}>
								lxy：{overview.syncStatus.lxy ? "已同步" : "待同步"}
							</span>
						</div>
					)}
				</header>

				{banner && (
					<output id="admin-banner" className="admin-banner" data-tone={banner.tone}>
						{banner.text}
					</output>
				)}

				{loading && <p className="admin-meta-line">正在加载配置...</p>}
				{loadError && (
					<div className="admin-banner" data-tone="error">
						{loadError}
					</div>
				)}

				{overview && (
					<>
						<section className="admin-section" aria-labelledby="providers-heading">
							<div className="admin-section-header">
								<h2 id="providers-heading">模型供应商与模型目录</h2>
								<button
									id="add-provider-btn"
									type="button"
									className="btn btn-primary"
									onClick={openCreateProvider}
								>
									新增供应商
								</button>
							</div>

							{overview.providers.length === 0 ? (
								<div className="admin-card">
									<p className="admin-meta-line">尚未配置任何模型供应商，请先点击「新增供应商」。</p>
								</div>
							) : (
								overview.providers.map((provider) => {
									const providerModels = overview.models.filter((item) => item.providerId === provider.id);
									const probe = probeByProvider[provider.id];
									return (
										<article key={provider.id} className="admin-card" data-provider-id={provider.id}>
											<div className="admin-card-head">
												<div>
													<div className="admin-card-title">
														<strong>{provider.name}</strong>
														<span className="admin-badge">
															{provider.kind === "builtin" ? "Pi 内置" : "自定义兼容"}
														</span>
														<span className="admin-badge" data-tone={provider.enabled ? "ok" : "warn"}>
															{provider.enabled ? "已启用" : "已停用"}
														</span>
														<span className="admin-badge">
															密钥：{provider.hasApiKey ? provider.apiKeyHint : "未配置"}
														</span>
													</div>
													<p className="admin-meta-line">
														标识：{provider.id}
														{provider.builtinProviderId ? ` · 内置源：${provider.builtinProviderId}` : ""}
														{provider.api ? ` · 协议：${provider.api}` : ""}
														{provider.baseUrl ? ` · 地址：${provider.baseUrl}` : ""}
													</p>
													{probe && (
														<p className="admin-meta-line" data-probe-ok={String(probe.ok)}>
															连接测试：{probe.text}
														</p>
													)}
												</div>
												<div className="admin-actions">
													<button
														type="button"
														className="btn btn-subtle"
														disabled={busyKey !== null}
														onClick={() => void testProvider(provider)}
													>
														测试连接
													</button>
													<button
														type="button"
														className="btn btn-subtle"
														disabled={busyKey !== null}
														onClick={() => openCreateModel(provider)}
													>
														添加模型
													</button>
													<button
														type="button"
														className="btn btn-subtle"
														disabled={busyKey !== null}
														onClick={() => openEditProvider(provider)}
													>
														编辑
													</button>
													<button
														type="button"
														className="btn btn-subtle"
														disabled={busyKey !== null}
														onClick={() => void toggleProviderEnabled(provider)}
													>
														{provider.enabled ? "停用" : "启用"}
													</button>
													<button
														type="button"
														className="btn btn-subtle"
														disabled={busyKey !== null}
														onClick={() => void deleteProvider(provider)}
													>
														删除
													</button>
												</div>
											</div>

											<ul className="admin-model-list">
												{providerModels.length === 0 ? (
													<li className="admin-model-row">
														<span className="admin-meta-line">该供应商下暂无模型条目。</span>
													</li>
												) : (
													providerModels.map((model) => (
														<li
															key={model.modelKey}
															className="admin-model-row"
															data-model-key={model.modelKey}
														>
															<div className="admin-model-info">
																<div className="admin-card-title">
																	<strong>{model.displayName}</strong>
																	<span
																		className="admin-badge"
																		data-tone={model.enabled ? "ok" : "warn"}
																	>
																		{model.enabled ? "已启用" : "已停用"}
																	</span>
																</div>
																<div className="admin-model-badges">
																	<span className="admin-meta-line">{model.modelId}</span>
																	<span className="admin-badge">
																		{model.supportsImages ? "支持图片" : "仅文本"}
																	</span>
																	<span className="admin-badge">
																		{model.reasoning
																			? `支持推理 · 默认${thinkingLabel(model.defaultThinkingLevel)}`
																			: "不推理"}
																	</span>
																</div>
															</div>
															<div className="admin-actions">
																<button
																	type="button"
																	className="btn btn-subtle"
																	disabled={busyKey !== null}
																	onClick={() => openEditModel(model)}
																>
																	编辑
																</button>
																<button
																	type="button"
																	className="btn btn-subtle"
																	disabled={busyKey !== null}
																	onClick={() => void toggleModelEnabled(model)}
																>
																	{model.enabled ? "停用" : "启用"}
																</button>
																<button
																	type="button"
																	className="btn btn-subtle"
																	disabled={busyKey !== null}
																	onClick={() => void deleteModel(model)}
																>
																	删除
																</button>
															</div>
														</li>
													))
												)}
											</ul>
										</article>
									);
								})
							)}
						</section>

						<section className="admin-section" aria-labelledby="user-policies-heading">
							<div className="admin-section-header">
								<h2 id="user-policies-heading">用户可用模型与默认模型</h2>
							</div>
							<div className="admin-user-grid">
								{overview.users.map((user) => {
									const draft = userDrafts[user.username];
									const status = userStatus[user.username];
									const allowedSet = new Set(draft.allowedModelKeys);
									const candidateDefaults = activeCatalogModels.filter((item) =>
										allowedSet.has(item.modelKey),
									);
									return (
										<article key={user.username} className="admin-card" data-user-policy={user.username}>
											<div className="admin-card-head">
												<div>
													<strong>{user.username}</strong>
													<p className="admin-meta-line">已授权 {candidateDefaults.length} 个模型</p>
												</div>
												<button
													type="button"
													className="btn btn-primary"
													disabled={busyKey !== null}
													onClick={() => void saveUserModels(user.username)}
												>
													保存分配
												</button>
											</div>

											{status && (
												<output className="admin-banner" data-tone={status.tone}>
													{status.text}
												</output>
											)}

											<div className="admin-check-list">
												<span className="admin-field-label">可用模型</span>
												{activeCatalogModels.length === 0 ? (
													<p className="admin-meta-line">暂无已启用模型。</p>
												) : (
													activeCatalogModels.map((model) => {
														const checked = allowedSet.has(model.modelKey);
														return (
															<label key={model.modelKey} className="admin-check-item">
																<input
																	type="checkbox"
																	checked={checked}
																	onChange={(event) => {
																		const nextAllowed = event.target.checked
																			? [...draft.allowedModelKeys, model.modelKey]
																			: draft.allowedModelKeys.filter((k) => k !== model.modelKey);
																		const nextDefault = nextAllowed.includes(
																			draft.defaultModelKey ?? "",
																		)
																			? draft.defaultModelKey
																			: (nextAllowed[0] ?? null);
																		setUserStatus((prev) => ({ ...prev, [user.username]: null }));
																		setUserDrafts((prev) => ({
																			...prev,
																			[user.username]: {
																				allowedModelKeys: nextAllowed,
																				defaultModelKey: nextDefault,
																			},
																		}));
																	}}
																/>
																<span>
																	{model.displayName} ({model.modelKey})
																</span>
															</label>
														);
													})
												)}
											</div>

											<div className="admin-field">
												<label htmlFor={`default-model-${user.username}`}>默认模型</label>
												<select
													id={`default-model-${user.username}`}
													value={draft.defaultModelKey ?? ""}
													disabled={candidateDefaults.length === 0}
													onChange={(event) => {
														setUserStatus((prev) => ({ ...prev, [user.username]: null }));
														setUserDrafts((prev) => ({
															...prev,
															[user.username]: {
																...draft,
																defaultModelKey: event.target.value || null,
															},
														}));
													}}
												>
													{candidateDefaults.length === 0 ? (
														<option value="">暂无可用模型</option>
													) : (
														candidateDefaults.map((model) => (
															<option key={model.modelKey} value={model.modelKey}>
																{model.displayName} ({model.modelKey})
															</option>
														))
													)}
												</select>
											</div>
										</article>
									);
								})}
							</div>
						</section>

						<section className="admin-section" aria-labelledby="accounts-heading">
							<div className="admin-section-header">
								<h2 id="accounts-heading">已有账号管理</h2>
							</div>
							<div className="admin-user-grid">
								{overview.accounts.map((account) => {
									const isSelf = account.username === "assistant";
									return (
										<article key={account.username} className="admin-card" data-account={account.username}>
											<div className="admin-card-head">
												<div>
													<div className="admin-card-title">
														<strong>{account.username}</strong>
														<span className="admin-badge">{isSelf ? "管理员" : "普通用户"}</span>
														<span className="admin-badge" data-tone={account.enabled ? "ok" : "warn"}>
															{account.enabled ? "已启用" : "已停用"}
														</span>
													</div>
												</div>
												<div className="admin-actions">
													{!isSelf && account.username === "lxy" && (
														<button
															type="button"
															className="btn btn-subtle"
															disabled={busyKey !== null}
															onClick={() => {
																setAccountError("");
																setAccountModal({
																	kind: "access",
																	username: "lxy",
																	mode: account.enabled ? "disable" : "enable",
																	confirmPassword: "",
																});
															}}
														>
															{account.enabled ? "停用账号" : "启用账号"}
														</button>
													)}
													{(account.username === "assistant" || account.username === "lxy") && (
														<button
															type="button"
															className="btn btn-subtle"
															disabled={busyKey !== null}
															onClick={() => {
																setAccountError("");
																setAccountModal({
																	kind: "password",
																	username: account.username as "assistant" | "lxy",
																	newPassword: "",
																	confirmPassword: "",
																});
															}}
														>
															重置密码
														</button>
													)}
												</div>
											</div>
										</article>
									);
								})}
							</div>
						</section>
					</>
				)}
			</main>

			<dialog
				ref={providerDialogRef}
				className="admin-dialog"
				onCancel={(event) => {
					event.preventDefault();
					if (!busyKey) setProviderModal(null);
				}}
			>
				{providerModal && (
					<form
						className="admin-form-grid"
						onSubmit={(event) => {
							event.preventDefault();
							void submitProvider(providerModal);
						}}
					>
						<h3>{providerModal.mode === "create" ? "新增模型供应商" : `编辑供应商：${providerModal.id}`}</h3>
						<div className="admin-field-row">
							<div className="admin-field">
								<label htmlFor="provider-kind">供应商类型</label>
								<select
									id="provider-kind"
									value={providerModal.kind}
									disabled={providerModal.mode === "edit"}
									onChange={(event) => {
										const kind = event.target.value as "builtin" | "custom";
										const firstBuiltin = overview?.builtinProviders[0];
										setProviderModal({
											...providerModal,
											kind,
											...(kind === "builtin" && firstBuiltin
												? {
														builtinProviderId: firstBuiltin.id,
														id: providerModal.mode === "create" ? firstBuiltin.id : providerModal.id,
														name: firstBuiltin.name,
													}
												: {}),
										});
									}}
								>
									<option value="builtin">Pi 内置供应商</option>
									<option value="custom">自定义兼容供应商</option>
								</select>
							</div>
							<div className="admin-field">
								<label htmlFor="provider-id">供应商标识（唯一 ID）</label>
								<input
									id="provider-id"
									type="text"
									required
									disabled={providerModal.mode === "edit"}
									value={providerModal.id}
									onChange={(event) => setProviderModal({ ...providerModal, id: event.target.value })}
									placeholder="例如 opencode-go 或 my-openai"
								/>
							</div>
						</div>

						{providerModal.kind === "builtin" && overview && (
							<div className="admin-field">
								<label htmlFor="provider-builtin">Pi 内置供应商目录</label>
								<select
									id="provider-builtin"
									value={providerModal.builtinProviderId}
									onChange={(event) => {
										const picked = overview.builtinProviders.find((p) => p.id === event.target.value);
										setProviderModal({
											...providerModal,
											builtinProviderId: event.target.value,
											...(providerModal.mode === "create" && picked
												? { id: picked.id, name: picked.name }
												: {}),
										});
									}}
								>
									{overview.builtinProviders.map((item) => (
										<option key={item.id} value={item.id}>
											{item.name} ({item.id})
										</option>
									))}
								</select>
							</div>
						)}

						<div className="admin-field">
							<label htmlFor="provider-name">显示名称</label>
							<input
								id="provider-name"
								type="text"
								required
								value={providerModal.name}
								onChange={(event) => setProviderModal({ ...providerModal, name: event.target.value })}
							/>
						</div>

						{providerModal.kind === "custom" && (
							<div className="admin-field">
								<label htmlFor="provider-api">接口协议</label>
								<select
									id="provider-api"
									value={providerModal.api}
									onChange={(event) => setProviderModal({ ...providerModal, api: event.target.value })}
								>
									{customApis.map((item) => (
										<option key={item.value} value={item.value}>
											{item.label}
										</option>
									))}
								</select>
							</div>
						)}

						<div className="admin-field">
							<label htmlFor="provider-baseurl">
								{providerModal.kind === "custom" ? "Base URL（必填）" : "自定义 Base URL（可选，留空沿用内置）"}
							</label>
							<input
								id="provider-baseurl"
								type="url"
								required={providerModal.kind === "custom"}
								value={providerModal.baseUrl}
								onChange={(event) => setProviderModal({ ...providerModal, baseUrl: event.target.value })}
								placeholder="https://api.example.com/v1"
							/>
						</div>

						<div className="admin-field">
							<label htmlFor="provider-apikey">
								{providerModal.mode === "edit" && providerModal.hasApiKey
									? "API 密钥（留空保持现有密钥不变）"
									: "API 密钥（只写不回显）"}
							</label>
							<input
								id="provider-apikey"
								type="password"
								required={providerModal.mode === "create"}
								value={providerModal.apiKey}
								onChange={(event) => setProviderModal({ ...providerModal, apiKey: event.target.value })}
							/>
						</div>

						{(providerModal.mode === "create" || providerModal.apiKey.trim() !== "") && (
							<div className="admin-field">
								<label htmlFor="provider-confirm-password">确认管理员当前密码（写入密钥必填）</label>
								<input
									id="provider-confirm-password"
									type="password"
									required
									value={providerModal.confirmPassword}
									onChange={(event) =>
										setProviderModal({ ...providerModal, confirmPassword: event.target.value })
									}
								/>
							</div>
						)}

						<label className="admin-check-item">
							<input
								type="checkbox"
								checked={providerModal.enabled}
								onChange={(event) => setProviderModal({ ...providerModal, enabled: event.target.checked })}
							/>
							<span>启用该供应商</span>
						</label>

						{providerError && <p className="notice">{providerError}</p>}
						<div className="admin-dialog-actions">
							<button
								type="button"
								className="btn btn-subtle"
								disabled={busyKey !== null}
								onClick={() => setProviderModal(null)}
							>
								取消
							</button>
							<button type="submit" className="btn btn-primary" disabled={busyKey !== null}>
								保存供应商
							</button>
						</div>
					</form>
				)}
			</dialog>

			<dialog
				ref={modelDialogRef}
				className="admin-dialog"
				onCancel={(event) => {
					event.preventDefault();
					if (!busyKey) setModelModal(null);
				}}
			>
				{modelModal && (
					<form
						className="admin-form-grid"
						onSubmit={(event) => {
							event.preventDefault();
							void submitModel(modelModal);
						}}
					>
						<h3>{modelModal.mode === "create" ? "添加模型条目" : `编辑模型：${modelModal.modelId}`}</h3>

						{modelModal.mode === "create" && modalBuiltinProvider && (
							<div className="admin-field">
								<label htmlFor="model-builtin-pick">从内置模型目录快选（也可下方手动输入）</label>
								<select
									id="model-builtin-pick"
									value={
										modalBuiltinProvider.models.some((item) => item.id === modelModal.modelId)
											? modelModal.modelId
											: ""
									}
									onChange={(event) => {
										const picked = modalBuiltinProvider.models.find((m) => m.id === event.target.value);
										if (!picked) return;
										setModelModal({
											...modelModal,
											modelId: picked.id,
											displayName: picked.name,
											api: picked.api,
											supportsImages: picked.supportsImages,
											reasoning: picked.reasoning,
											supportedThinkingLevels: picked.supportedThinkingLevels,
											defaultThinkingLevel: picked.defaultThinkingLevel,
											contextWindow: picked.contextWindow,
											maxTokens: picked.maxTokens,
										});
									}}
								>
									<option value="">自定义模型 ID</option>
									{modalBuiltinProvider.models.map((item) => (
										<option key={item.id} value={item.id}>
											{item.name} ({item.id})
										</option>
									))}
								</select>
							</div>
						)}

						<div className="admin-field-row">
							<div className="admin-field">
								<label htmlFor="model-id-input">模型 ID</label>
								<input
									id="model-id-input"
									type="text"
									required
									disabled={modelModal.mode === "edit"}
									value={modelModal.modelId}
									onChange={(event) => setModelModal({ ...modelModal, modelId: event.target.value })}
								/>
							</div>
							<div className="admin-field">
								<label htmlFor="model-display-input">聊天页显示名称</label>
								<input
									id="model-display-input"
									type="text"
									required
									value={modelModal.displayName}
									onChange={(event) => setModelModal({ ...modelModal, displayName: event.target.value })}
								/>
							</div>
						</div>

						<div className="admin-field-row">
							<div className="admin-field">
								<label htmlFor="model-context">上下文窗口</label>
								<input
									id="model-context"
									type="number"
									min={1024}
									required
									value={modelModal.contextWindow}
									onChange={(event) =>
										setModelModal({ ...modelModal, contextWindow: Number(event.target.value) || 128_000 })
									}
								/>
							</div>
							<div className="admin-field">
								<label htmlFor="model-max-tokens">最大输出 Tokens</label>
								<input
									id="model-max-tokens"
									type="number"
									min={256}
									required
									value={modelModal.maxTokens}
									onChange={(event) =>
										setModelModal({ ...modelModal, maxTokens: Number(event.target.value) || 16_384 })
									}
								/>
							</div>
						</div>

						<label className="admin-check-item">
							<input
								type="checkbox"
								checked={modelModal.supportsImages}
								onChange={(event) => setModelModal({ ...modelModal, supportsImages: event.target.checked })}
							/>
							<span>支持图片输入（Vision）</span>
						</label>

						<label className="admin-check-item">
							<input
								type="checkbox"
								checked={modelModal.reasoning}
								onChange={(event) => {
									const reasoning = event.target.checked;
									const levels = reasoning
										? modelModal.supportedThinkingLevels.length > 1 ||
											modelModal.supportedThinkingLevels[0] !== "off"
											? modelModal.supportedThinkingLevels
											: (["off", "low", "medium", "high"] as ThinkingLevel[])
										: (["off"] as ThinkingLevel[]);
									setModelModal({
										...modelModal,
										reasoning,
										supportedThinkingLevels: levels,
										defaultThinkingLevel: reasoning
											? levels.includes("medium")
												? "medium"
												: (levels[0] ?? "off")
											: "off",
									});
								}}
							/>
							<span>支持推理思考（Reasoning）</span>
						</label>

						{modelModal.reasoning && (
							<>
								<div className="admin-field">
									<span className="admin-field-label">支持的思考强度档位</span>
									<div className="admin-thinking-checks">
										{thinkingLevels.map((level) => {
											const checked = modelModal.supportedThinkingLevels.includes(level);
											return (
												<label key={level} className="admin-check-item">
													<input
														type="checkbox"
														checked={checked}
														onChange={(event) => {
															const next = event.target.checked
																? thinkingLevels.filter(
																		(item) =>
																			item === level ||
																			modelModal.supportedThinkingLevels.includes(item),
																	)
																: modelModal.supportedThinkingLevels.filter((item) => item !== level);
															const safe = next.length ? next : (["off"] as ThinkingLevel[]);
															setModelModal({
																...modelModal,
																supportedThinkingLevels: safe,
																defaultThinkingLevel: safe.includes(modelModal.defaultThinkingLevel)
																	? modelModal.defaultThinkingLevel
																	: safe[0],
															});
														}}
													/>
													<span>{thinkingLabel(level)}</span>
												</label>
											);
										})}
									</div>
								</div>

								<div className="admin-field">
									<label htmlFor="model-default-thinking">默认思考强度</label>
									<select
										id="model-default-thinking"
										value={modelModal.defaultThinkingLevel}
										onChange={(event) =>
											setModelModal({
												...modelModal,
												defaultThinkingLevel: event.target.value as ThinkingLevel,
											})
										}
									>
										{modelModal.supportedThinkingLevels.map((level) => (
											<option key={level} value={level}>
												{thinkingLabel(level)}
											</option>
										))}
									</select>
								</div>
							</>
						)}

						<label className="admin-check-item">
							<input
								type="checkbox"
								checked={modelModal.enabled}
								onChange={(event) => setModelModal({ ...modelModal, enabled: event.target.checked })}
							/>
							<span>启用该模型</span>
						</label>

						{modelError && <p className="notice">{modelError}</p>}
						<div className="admin-dialog-actions">
							<button
								type="button"
								className="btn btn-subtle"
								disabled={busyKey !== null}
								onClick={() => setModelModal(null)}
							>
								取消
							</button>
							<button type="submit" className="btn btn-primary" disabled={busyKey !== null}>
								保存模型
							</button>
						</div>
					</form>
				)}
			</dialog>

			<dialog
				ref={accountDialogRef}
				className="admin-dialog"
				onCancel={(event) => {
					event.preventDefault();
					if (!busyKey) setAccountModal(null);
				}}
			>
				{accountModal && (
					<form className="admin-form-grid" onSubmit={(event) => void handleAccountSubmit(event)}>
						<h3>
							{accountModal.kind === "access"
								? `${accountModal.mode === "disable" ? "停用" : "启用"}账号 ${accountModal.username}`
								: `重置 ${accountModal.username} 登录密码`}
						</h3>
						{accountModal.kind === "access" ? (
							<p className="admin-meta-line">
								{accountModal.mode === "disable"
									? "停用后将立即吊销该账号的所有登录会话并断开实时连接，但保留其私有对话、记忆和目标数据。"
									: "启用后该账号可使用其已有密码重新登录。"}
							</p>
						) : (
							<div className="admin-field">
								<label htmlFor="account-new-password">新密码（至少 9 位，须包含字母与数字）</label>
								<input
									id="account-new-password"
									type="password"
									required
									value={accountModal.newPassword}
									onChange={(event) => setAccountModal({ ...accountModal, newPassword: event.target.value })}
								/>
							</div>
						)}
						<div className="admin-field">
							<label htmlFor="account-confirm-password">确认管理员（assistant）当前密码</label>
							<input
								id="account-confirm-password"
								type="password"
								required
								value={accountModal.confirmPassword}
								onChange={(event) => setAccountModal({ ...accountModal, confirmPassword: event.target.value })}
							/>
						</div>
						{accountError && <p className="notice">{accountError}</p>}
						<div className="admin-dialog-actions">
							<button
								type="button"
								className="btn btn-subtle"
								disabled={busyKey !== null}
								onClick={() => setAccountModal(null)}
							>
								取消
							</button>
							<button type="submit" className="btn btn-primary" disabled={busyKey !== null}>
								确认提交
							</button>
						</div>
					</form>
				)}
			</dialog>

			<dialog
				ref={conflictDialogRef}
				className="admin-dialog"
				onCancel={(event) => {
					event.preventDefault();
					if (!busyKey) setConflict(null);
				}}
			>
				{conflict && (
					<form
						className="admin-form-grid"
						onSubmit={(event) => {
							event.preventDefault();
							setConflictError("");
							void conflict.retry(conflict.choices).catch((err: unknown) => {
								setConflictError(err instanceof Error ? err.message : "操作失败。");
							});
						}}
					>
						<h3>需要更换受影响用户的默认模型</h3>
						<p className="admin-meta-line">
							以下用户的当前默认模型将被移除或停用，请为其选择新的默认模型后再继续保存：
						</p>
						{conflict.affectedUsers.map((item) => (
							<div key={item.username} className="admin-field">
								<label htmlFor={`conflict-default-${item.username}`}>
									{item.username}（原默认：{item.currentDefaultModelKey}）
								</label>
								<select
									id={`conflict-default-${item.username}`}
									value={conflict.choices[item.username] ?? ""}
									onChange={(event) =>
										setConflict({
											...conflict,
											choices: {
												...conflict.choices,
												[item.username]: event.target.value || null,
											},
										})
									}
								>
									{item.candidateModelKeys.length === 0 ? (
										<option value="">清空默认模型（暂无其他可用模型）</option>
									) : (
										item.candidateModelKeys.map((key) => (
											<option key={key} value={key}>
												{key}
											</option>
										))
									)}
								</select>
							</div>
						))}
						{conflictError && <p className="notice">{conflictError}</p>}
						<div className="admin-dialog-actions">
							<button
								type="button"
								className="btn btn-subtle"
								disabled={busyKey !== null}
								onClick={() => setConflict(null)}
							>
								取消
							</button>
							<button type="submit" className="btn btn-primary" disabled={busyKey !== null}>
								确认更换并保存
							</button>
						</div>
					</form>
				)}
			</dialog>
		</div>
	);
}

function activeModelKeySet(providers: readonly AdminProviderView[], models: readonly AdminModelView[]): Set<string> {
	const enabledProviders = new Set(providers.filter((p) => p.enabled).map((p) => p.id));
	return new Set(models.filter((m) => m.enabled && enabledProviders.has(m.providerId)).map((m) => m.modelKey));
}

function syncDialog(el: HTMLDialogElement | null, open: boolean): void {
	if (!el) return;
	if (open && !el.open) el.showModal();
	else if (!open && el.open) el.close();
}
