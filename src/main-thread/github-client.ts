// Calls the GitHub REST API with an account's read-only token and bounds every upstream failure (ADR 0042).
export type GitHubRepository = {
	fullName: string;
	defaultBranch: string;
	private: boolean;
	updatedAt: number | null;
};

export type GitHubErrorCode =
	| "invalid_token"
	| "forbidden"
	| "not_found"
	| "invalid_request"
	| "rate_limited"
	| "timeout"
	| "network"
	| "server"
	| "invalid_response"
	| "not_configured";

export type GitHubError = { code: GitHubErrorCode; message: string; status: number | null };

export type GitHubRepositoriesResult =
	| { ok: true; repositories: GitHubRepository[]; tokenExpiresAt: number | null }
	| { ok: false; error: GitHubError };

type RawResponse = { ok: true; body: unknown; tokenExpiresAt: number | null } | { ok: false; error: GitHubError };

const requestTimeoutMs = 15_000;
const repositoryLimit = 100;
const defaultBaseUrl = "https://api.github.com";

export class GitHubClient {
	readonly #baseUrl: string;

	constructor(options: { apiBaseUrl?: string } = {}) {
		this.#baseUrl = (options.apiBaseUrl ?? defaultBaseUrl).replace(/\/+$/, "");
	}

	async listRepositories(token: string): Promise<GitHubRepositoriesResult> {
		const response = await this.#get(token, `/user/repos?per_page=${repositoryLimit}&sort=updated&direction=desc`);
		if (!response.ok) return response;
		const repositories = parseRepositories(response.body);
		if (!repositories) return { ok: false, error: invalidResponse() };
		return { ok: true, repositories, tokenExpiresAt: response.tokenExpiresAt };
	}

	async #get(token: string, path: string): Promise<RawResponse> {
		const timeout = AbortSignal.timeout(requestTimeoutMs);
		let response: Response;
		try {
			response = await fetch(`${this.#baseUrl}${path}`, {
				headers: {
					accept: "application/vnd.github+json",
					authorization: `Bearer ${token}`,
					"x-github-api-version": "2022-11-28",
					"user-agent": "clio-personal-assistant",
				},
				redirect: "error",
				signal: timeout,
			});
		} catch {
			return { ok: false, error: requestFailure(timeout) };
		}
		const tokenExpiresAt = parseExpiration(response.headers.get("github-authentication-token-expiration"));
		if (!response.ok) {
			const rateLimited =
				response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after");
			await response.body?.cancel();
			return { ok: false, error: upstreamFailure(response.status, rateLimited) };
		}
		try {
			return { ok: true, body: await response.json(), tokenExpiresAt };
		} catch {
			return { ok: false, error: invalidResponse() };
		}
	}
}

function requestFailure(timeout: AbortSignal): GitHubError {
	return timeout.aborted
		? { code: "timeout", message: "连接 GitHub 超时，请检查网络后重试。", status: null }
		: { code: "network", message: "无法连接 GitHub，请检查网络后重试。", status: null };
}

function upstreamFailure(status: number, rateLimited: boolean): GitHubError {
	if (status === 401) {
		return { code: "invalid_token", message: "GitHub 访问令牌无效或已过期，请重新生成并保存。", status };
	}
	if (rateLimited || status === 429) {
		return { code: "rate_limited", message: "GitHub 接口触发速率限制，请稍后再试。", status };
	}
	if (status === 403) {
		return {
			code: "forbidden",
			message: "GitHub 拒绝访问，请确认令牌权限包含 Contents: Read-only 与 Metadata: Read-only。",
			status,
		};
	}
	if (status === 404) {
		return { code: "not_found", message: "GitHub 上找不到目标资源，或当前令牌无权访问。", status };
	}
	if (status === 422) {
		return { code: "invalid_request", message: "GitHub 拒绝了请求参数。", status };
	}
	if (status >= 500) {
		return { code: "server", message: "GitHub 服务暂时不可用，请稍后重试。", status };
	}
	return invalidResponse(status);
}

function invalidResponse(status: number | null = null): GitHubError {
	return { code: "invalid_response", message: "GitHub 返回的数据格式不正确。", status };
}

function parseRepositories(body: unknown): GitHubRepository[] | undefined {
	if (!Array.isArray(body)) return;
	const repositories: GitHubRepository[] = [];
	for (const entry of body) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const value = entry as Record<string, unknown>;
		const fullName = typeof value.full_name === "string" ? value.full_name.trim() : "";
		if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(fullName)) continue;
		const defaultBranch = typeof value.default_branch === "string" ? value.default_branch.trim() : "";
		if (!defaultBranch) continue;
		const updatedAt = typeof value.updated_at === "string" ? Date.parse(value.updated_at) : Number.NaN;
		repositories.push({
			fullName,
			defaultBranch,
			private: value.private === true,
			updatedAt: Number.isFinite(updatedAt) ? updatedAt : null,
		});
		if (repositories.length === repositoryLimit) break;
	}
	return repositories;
}

function parseExpiration(value: string | null): number | null {
	if (!value) return null;
	// GitHub returns "YYYY-MM-DD HH:MM:SS UTC" for fine-grained tokens; ISO timestamps also parse.
	const parsed = Date.parse(value.replace(/\s+UTC$/i, "Z").replace(" ", "T"));
	return Number.isFinite(parsed) ? parsed : null;
}
