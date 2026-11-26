import type { ThinkingLevel } from "../chat/types.ts";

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

export type AdminProviderView = {
	id: string;
	kind: "builtin" | "custom";
	builtinProviderId: string | null;
	name: string;
	api: string | null;
	baseUrl: string | null;
	hasApiKey: boolean;
	apiKeyHint: string;
	enabled: boolean;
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
	username: "assistant" | "lxy";
	defaultModelKey: string | null;
	allowedModelKeys: string[];
};

export type AdminAccountView = {
	username: string;
	enabled: boolean;
};

export type AdminOverviewResponse = {
	builtinProviders: BuiltinCatalogProvider[];
	providers: AdminProviderView[];
	models: AdminModelView[];
	users: AdminUserPolicyView[];
	accounts: AdminAccountView[];
	syncStatus: { assistant: boolean; lxy: boolean };
};

export type DefaultModelConflictUser = {
	username: "assistant" | "lxy";
	currentDefaultModelKey: string;
	candidateModelKeys: string[];
};
