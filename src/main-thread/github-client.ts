// Calls the GitHub REST API with an account's read-only token and bounds every upstream failure (ADR 0042).
export type GitHubRepository = {
	fullName: string;
	defaultBranch: string;
	private: boolean;
	updatedAt: number | null;
};

export type GitHubRepositoryInfo = { fullName: string; defaultBranch: string; private: boolean };

export type GitHubCommit = { sha: string; message: string; committedAt: number | null };

export type GitHubEntryType = "file" | "dir" | "symlink" | "submodule";
export type GitHubEntry = { name: string; path: string; type: GitHubEntryType; size: number | null };

export type GitHubFile = { path: string; size: number; text: string };

export type GitHubCodeMatch = { path: string; fragments: string[] };
export type GitHubCodeSearch = { totalCount: number; incomplete: boolean; matches: GitHubCodeMatch[] };

export type GitHubCommitSummary = { sha: string; message: string; author: string; committedAt: number | null };

export type GitHubDiffFile = {
	path: string;
	status: string;
	additions: number;
	deletions: number;
	changes: number;
	patch: string | null;
};

export type GitHubCommitDiff = {
	sha: string;
	message: string;
	author: string;
	committedAt: number | null;
	files: GitHubDiffFile[];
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
	| "not_configured"
	| "stopped"
	| "not_a_directory"
	| "not_a_file"
	| "binary_file"
	| "file_too_large";

export type GitHubError = { code: GitHubErrorCode; message: string; status: number | null };

export type GitHubResult<T> = { ok: true; value: T; tokenExpiresAt: number | null } | { ok: false; error: GitHubError };

export type GitHubRepositoriesResult = GitHubResult<GitHubRepository[]>;

type RawResponse = { ok: true; body: unknown; tokenExpiresAt: number | null } | { ok: false; error: GitHubError };

const requestTimeoutMs = 15_000;
const repositoryLimit = 100;
const bodyLimit = 8 * 1024 * 1024;
const fileLimit = 1_000_000;
const searchLimit = 50;
const defaultBaseUrl = "https://api.github.com";

export class GitHubClient {
	readonly #baseUrl: string;

	constructor(options: { apiBaseUrl?: string } = {}) {
		this.#baseUrl = (options.apiBaseUrl ?? defaultBaseUrl).replace(/\/+$/, "");
	}

	async listRepositories(token: string, signal?: AbortSignal): Promise<GitHubRepositoriesResult> {
		const response = await this.#get(
			token,
			`/user/repos?per_page=${repositoryLimit}&sort=updated&direction=desc`,
			signal,
		);
		if (!response.ok) return response;
		const repositories = parseRepositories(response.body);
		if (!repositories) return { ok: false, error: invalidResponse() };
		return { ok: true, value: repositories, tokenExpiresAt: response.tokenExpiresAt };
	}

	async getRepository(
		token: string,
		fullName: string,
		signal?: AbortSignal,
	): Promise<GitHubResult<GitHubRepositoryInfo>> {
		const response = await this.#get(token, `/repos/${repositoryPath(fullName)}`, signal);
		if (!response.ok) return response;
		const body = response.body;
		if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: invalidResponse() };
		const value = body as Record<string, unknown>;
		const canonical = typeof value.full_name === "string" ? value.full_name : "";
		const defaultBranch = typeof value.default_branch === "string" ? value.default_branch.trim() : "";
		if (canonical.toLowerCase() !== fullName.toLowerCase() || !defaultBranch)
			return { ok: false, error: invalidResponse() };
		return {
			ok: true,
			value: { fullName: canonical, defaultBranch, private: value.private === true },
			tokenExpiresAt: response.tokenExpiresAt,
		};
	}

	async resolveCommit(
		token: string,
		fullName: string,
		ref: string,
		signal?: AbortSignal,
	): Promise<GitHubResult<GitHubCommit>> {
		const path = `/repos/${repositoryPath(fullName)}/commits?sha=${encodeURIComponent(ref)}&per_page=1`;
		const response = await this.#get(token, path, signal);
		if (!response.ok) return response;
		if (!Array.isArray(response.body) || !response.body.length) {
			return { ok: false, error: failure("not_found", "在 GitHub 上找不到指定的分支或提交。") };
		}
		const value = response.body[0];
		if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: invalidResponse() };
		const record = value as Record<string, unknown>;
		const sha = typeof record.sha === "string" && /^[0-9a-f]{40}$/.test(record.sha) ? record.sha : "";
		if (!sha) return { ok: false, error: invalidResponse() };
		const commit =
			record.commit && typeof record.commit === "object" ? (record.commit as Record<string, unknown>) : {};
		const rawMessage = typeof commit.message === "string" ? commit.message : "";
		const author =
			commit.author && typeof commit.author === "object" ? (commit.author as Record<string, unknown>) : {};
		const committedAt = typeof author.date === "string" ? Date.parse(author.date) : Number.NaN;
		return {
			ok: true,
			value: {
				sha,
				message: rawMessage.split("\n", 1)[0].trim().slice(0, 200).toWellFormed(),
				committedAt: Number.isFinite(committedAt) ? committedAt : null,
			},
			tokenExpiresAt: response.tokenExpiresAt,
		};
	}

	async listDirectory(
		token: string,
		fullName: string,
		path: string,
		ref: string,
		signal?: AbortSignal,
	): Promise<GitHubResult<GitHubEntry[]>> {
		const response = await this.#get(token, contentsPath(fullName, path, ref), signal);
		if (!response.ok) return response;
		if (!Array.isArray(response.body)) {
			if (isRecord(response.body) && response.body.type === "file") {
				return { ok: false, error: failure("not_a_directory", "该路径是一个文件，请改用 github_read_file。") };
			}
			return { ok: false, error: invalidResponse() };
		}
		const entries: GitHubEntry[] = [];
		for (const item of response.body) {
			const entry = parseEntry(item);
			if (entry) entries.push(entry);
		}
		return { ok: true, value: entries, tokenExpiresAt: response.tokenExpiresAt };
	}

	async readFile(
		token: string,
		fullName: string,
		path: string,
		ref: string,
		signal?: AbortSignal,
	): Promise<GitHubResult<GitHubFile>> {
		const response = await this.#get(token, contentsPath(fullName, path, ref), signal);
		if (!response.ok) return response;
		if (Array.isArray(response.body)) {
			return { ok: false, error: failure("not_a_file", "该路径是一个目录，请改用 github_list_files。") };
		}
		if (!isRecord(response.body) || response.body.type !== "file") {
			return { ok: false, error: failure("not_a_file", "该路径不是普通文本文件，无法按文件读取。") };
		}
		const value = response.body;
		const size = typeof value.size === "number" && Number.isFinite(value.size) ? value.size : 0;
		if (size > fileLimit) {
			return { ok: false, error: failure("file_too_large", "文件超过 1 MB，GitHub 内容接口无法完整读取。") };
		}
		if (value.encoding !== "base64" || typeof value.content !== "string") {
			return { ok: false, error: failure("file_too_large", "文件超过 1 MB，GitHub 内容接口无法完整读取。") };
		}
		const bytes = Buffer.from(value.content.replace(/\s+/g, ""), "base64");
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		} catch {
			return { ok: false, error: failure("binary_file", "该文件包含二进制内容，无法按文本读取。") };
		}
		if (text.includes("\0")) {
			return { ok: false, error: failure("binary_file", "该文件包含二进制内容，无法按文本读取。") };
		}
		return {
			ok: true,
			value: {
				path: typeof value.path === "string" ? value.path : path,
				size,
				text,
			},
			tokenExpiresAt: response.tokenExpiresAt,
		};
	}

	async searchCode(
		token: string,
		fullName: string,
		query: string,
		signal?: AbortSignal,
	): Promise<GitHubResult<GitHubCodeSearch>> {
		const path = `/search/code?q=${encodeURIComponent(`${query} repo:${fullName}`)}&per_page=${searchLimit}`;
		const response = await this.#get(token, path, signal, "application/vnd.github.text-match+json");
		if (!response.ok) return response;
		const body = response.body;
		if (!isRecord(body) || !Array.isArray(body.items)) return { ok: false, error: invalidResponse() };
		const matches: GitHubCodeMatch[] = [];
		for (const item of body.items) {
			if (!isRecord(item)) continue;
			const filePath = typeof item.path === "string" ? item.path.trim() : "";
			if (!filePath || filePath.length > 1024 || /[\p{Cc}\p{Cs}]/u.test(filePath)) continue;
			const fragments: string[] = [];
			if (Array.isArray(item.text_matches)) {
				for (const match of item.text_matches) {
					if (!isRecord(match) || typeof match.fragment !== "string") continue;
					const fragment = match.fragment.trim().slice(0, 400).toWellFormed();
					if (fragment) fragments.push(fragment);
					if (fragments.length === 3) break;
				}
			}
			matches.push({ path: filePath, fragments });
			if (matches.length === searchLimit) break;
		}
		return {
			ok: true,
			value: {
				totalCount: typeof body.total_count === "number" ? body.total_count : matches.length,
				incomplete: body.incomplete_results === true,
				matches,
			},
			tokenExpiresAt: response.tokenExpiresAt,
		};
	}

	async listCommits(
		token: string,
		fullName: string,
		ref: string,
		limit: number,
		signal?: AbortSignal,
	): Promise<GitHubResult<GitHubCommitSummary[]>> {
		const path = `/repos/${repositoryPath(fullName)}/commits?sha=${encodeURIComponent(ref)}&per_page=${limit}`;
		const response = await this.#get(token, path, signal);
		if (!response.ok) return response;
		if (!Array.isArray(response.body)) return { ok: false, error: invalidResponse() };
		const commits: GitHubCommitSummary[] = [];
		for (const entry of response.body) {
			if (!isRecord(entry)) continue;
			const sha = typeof entry.sha === "string" && /^[0-9a-f]{40}$/.test(entry.sha) ? entry.sha : "";
			if (!sha) continue;
			const commit = isRecord(entry.commit) ? entry.commit : {};
			const author = isRecord(commit.author) ? commit.author : {};
			const committedAt = typeof author.date === "string" ? Date.parse(author.date) : Number.NaN;
			commits.push({
				sha,
				message: firstLine(commit.message, 200),
				author: typeof author.name === "string" ? author.name.trim().slice(0, 120).toWellFormed() : "",
				committedAt: Number.isFinite(committedAt) ? committedAt : null,
			});
			if (commits.length === limit) break;
		}
		return { ok: true, value: commits, tokenExpiresAt: response.tokenExpiresAt };
	}

	async getCommitDiff(
		token: string,
		fullName: string,
		commit: string,
		signal?: AbortSignal,
	): Promise<GitHubResult<GitHubCommitDiff>> {
		const path = `/repos/${repositoryPath(fullName)}/commits/${encodeURIComponent(commit)}`;
		const response = await this.#get(token, path, signal);
		if (!response.ok) return response;
		const body = response.body;
		if (!isRecord(body)) return { ok: false, error: invalidResponse() };
		const sha = typeof body.sha === "string" && /^[0-9a-f]{40}$/.test(body.sha) ? body.sha : "";
		if (!sha) return { ok: false, error: invalidResponse() };
		const commitBody = isRecord(body.commit) ? body.commit : {};
		const author = isRecord(commitBody.author) ? commitBody.author : {};
		const committedAt = typeof author.date === "string" ? Date.parse(author.date) : Number.NaN;
		const files: GitHubDiffFile[] = [];
		if (Array.isArray(body.files)) {
			for (const entry of body.files) {
				if (!isRecord(entry)) continue;
				const filePath = typeof entry.filename === "string" ? entry.filename.trim() : "";
				if (!filePath || filePath.length > 1024 || /[\p{Cc}\p{Cs}]/u.test(filePath)) continue;
				files.push({
					path: filePath,
					status: typeof entry.status === "string" ? entry.status.slice(0, 40) : "modified",
					additions: count(entry.additions),
					deletions: count(entry.deletions),
					changes: count(entry.changes),
					patch: typeof entry.patch === "string" ? entry.patch : null,
				});
				if (files.length === 300) break;
			}
		}
		return {
			ok: true,
			value: {
				sha,
				message: firstLine(commitBody.message, 300),
				author: typeof author.name === "string" ? author.name.trim().slice(0, 120).toWellFormed() : "",
				committedAt: Number.isFinite(committedAt) ? committedAt : null,
				files,
			},
			tokenExpiresAt: response.tokenExpiresAt,
		};
	}

	async #get(
		token: string,
		path: string,
		signal?: AbortSignal,
		accept = "application/vnd.github+json",
	): Promise<RawResponse> {
		const timeout = AbortSignal.timeout(requestTimeoutMs);
		const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
		let response: Response;
		try {
			response = await fetch(`${this.#baseUrl}${path}`, {
				headers: {
					accept,
					authorization: `Bearer ${token}`,
					"x-github-api-version": "2022-11-28",
					"user-agent": "clio-personal-assistant",
				},
				redirect: "error",
				signal: abort,
			});
		} catch {
			return { ok: false, error: requestFailure(signal, timeout) };
		}
		const tokenExpiresAt = parseExpiration(response.headers.get("github-authentication-token-expiration"));
		if (!response.ok) {
			const rateLimited =
				response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after");
			await response.body?.cancel();
			return { ok: false, error: upstreamFailure(response.status, rateLimited) };
		}
		const body = await readJson(response);
		if (body === undefined) return { ok: false, error: invalidResponse() };
		return { ok: true, body, tokenExpiresAt };
	}
}

function requestFailure(signal: AbortSignal | undefined, timeout: AbortSignal): GitHubError {
	if (signal?.aborted) return { code: "stopped", message: "本轮请求已停止。", status: null };
	return timeout.aborted
		? { code: "timeout", message: "连接 GitHub 超时，请检查网络后重试。", status: null }
		: { code: "network", message: "无法连接 GitHub，请检查网络后重试。", status: null };
}

function upstreamFailure(status: number, rateLimited: boolean): GitHubError {
	if (status === 401) {
		return {
			code: "invalid_token",
			message: "GitHub 访问令牌无效或已过期，请在 Android 设置页检查或更新 PAT。",
			status,
		};
	}
	if (rateLimited || status === 429) {
		return { code: "rate_limited", message: "GitHub 接口触发速率限制，请稍后再试。", status };
	}
	if (status === 403) {
		return {
			code: "forbidden",
			message:
				"GitHub 拒绝访问，请确认令牌权限包含 Contents: Read-only 与 Metadata: Read-only，或在 Android 设置页更换 PAT。",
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

function failure(code: GitHubErrorCode, message: string): GitHubError {
	return { code, message, status: null };
}

function parseRepositories(body: unknown): GitHubRepository[] | undefined {
	if (!Array.isArray(body)) return;
	const repositories: GitHubRepository[] = [];
	for (const entry of body) {
		if (!isRecord(entry)) continue;
		const fullName = typeof entry.full_name === "string" ? entry.full_name.trim() : "";
		if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(fullName)) continue;
		const defaultBranch = typeof entry.default_branch === "string" ? entry.default_branch.trim() : "";
		if (!defaultBranch) continue;
		const updatedAt = typeof entry.updated_at === "string" ? Date.parse(entry.updated_at) : Number.NaN;
		repositories.push({
			fullName,
			defaultBranch,
			private: entry.private === true,
			updatedAt: Number.isFinite(updatedAt) ? updatedAt : null,
		});
		if (repositories.length === repositoryLimit) break;
	}
	return repositories;
}

function parseEntry(value: unknown): GitHubEntry | undefined {
	if (!isRecord(value)) return;
	const name = typeof value.name === "string" ? value.name.trim() : "";
	const path = typeof value.path === "string" ? value.path.trim() : "";
	const type = value.type;
	if (
		!name ||
		!path ||
		(type !== "file" && type !== "dir" && type !== "symlink" && type !== "submodule") ||
		/[\p{Cc}\p{Cs}]/u.test(name + path)
	) {
		return;
	}
	const size = typeof value.size === "number" && Number.isFinite(value.size) ? value.size : null;
	return { name, path, type, size };
}

function repositoryPath(fullName: string): string {
	const [owner, repo] = fullName.split("/");
	return `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

function contentsPath(fullName: string, path: string, ref: string): string {
	const suffix = path
		.split("/")
		.filter(Boolean)
		.map((segment) => encodeURIComponent(segment))
		.join("/");
	return `/repos/${repositoryPath(fullName)}/contents${suffix ? `/${suffix}` : ""}?ref=${encodeURIComponent(ref)}`;
}

async function readJson(response: Response): Promise<unknown> {
	const reader = response.body?.getReader();
	if (!reader) return;
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			size += chunk.value.byteLength;
			if (size > bodyLimit) {
				await reader.cancel();
				return;
			}
			chunks.push(chunk.value);
		}
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
	} catch {
		return;
	} finally {
		reader.releaseLock();
	}
}

function parseExpiration(value: string | null): number | null {
	if (!value) return null;
	// GitHub returns "YYYY-MM-DD HH:MM:SS UTC" for fine-grained tokens; ISO timestamps also parse.
	const parsed = Date.parse(value.replace(/\s+UTC$/i, "Z").replace(" ", "T"));
	return Number.isFinite(parsed) ? parsed : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function firstLine(value: unknown, limit: number): string {
	if (typeof value !== "string") return "";
	return value.split("\n", 1)[0].trim().slice(0, limit).toWellFormed();
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}
