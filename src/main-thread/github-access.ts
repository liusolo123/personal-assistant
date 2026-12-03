// Owns one account's GitHub credential and the read-only client that verifies it (ADR 0042).
import {
	GitHubClient,
	type GitHubError,
	type GitHubRepositoriesResult,
	type GitHubRepository,
} from "./github-client.ts";
import { type GitHubStatus, GitHubStore, validGitHubToken } from "./github-store.ts";

export type GitHubSaveResult =
	| { ok: true; status: GitHubStatus; tokenExpiresAt: number | null; repositories: GitHubRepository[] }
	| { ok: false; error: GitHubError };

export type GitHubTestResult =
	| { ok: true; checkedAt: number; tokenExpiresAt: number | null; repositories: GitHubRepository[] }
	| { ok: false; checkedAt: number; error: GitHubError };

export class GitHubAccess {
	readonly client: GitHubClient;
	readonly #store: GitHubStore;
	readonly #now: () => number;

	constructor(dataDir: string, options: { apiBaseUrl?: string; now?: () => number } = {}) {
		this.#store = new GitHubStore(dataDir, options.now);
		this.client = new GitHubClient({ apiBaseUrl: options.apiBaseUrl });
		this.#now = options.now ?? Date.now;
	}

	status(): GitHubStatus {
		return this.#store.status();
	}

	token(): string | undefined {
		return this.#store.token();
	}

	async save(rawToken: string): Promise<GitHubSaveResult> {
		const token = rawToken.trim();
		if (!validGitHubToken(token)) {
			return {
				ok: false,
				error: { code: "invalid_request", message: "请填写有效的 GitHub 访问令牌。", status: 400 },
			};
		}
		const connection = await this.client.listRepositories(token);
		if (!connection.ok) return connection;
		return {
			ok: true,
			status: this.#store.save(token),
			tokenExpiresAt: connection.tokenExpiresAt,
			repositories: connection.value,
		};
	}

	/** Re-checks the saved token; the caller never supplies one here. */
	async test(): Promise<GitHubTestResult> {
		const checkedAt = this.#now();
		const token = this.#store.token();
		if (!token) {
			return {
				ok: false,
				checkedAt,
				error: { code: "not_configured", message: "尚未配置 GitHub 访问令牌。", status: null },
			};
		}
		const connection: GitHubRepositoriesResult = await this.client.listRepositories(token);
		if (!connection.ok) return { ok: false, checkedAt, error: connection.error };
		return {
			ok: true,
			checkedAt,
			tokenExpiresAt: connection.tokenExpiresAt,
			repositories: connection.value,
		};
	}

	clear(): GitHubStatus {
		return this.#store.clear();
	}
}
