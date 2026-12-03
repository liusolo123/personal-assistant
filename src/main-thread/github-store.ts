// Persists each account's read-only GitHub token beside the other private Pi credentials (ADR 0042).
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type GitHubStatus = { configured: boolean; updatedAt: number | null };

type Credential = { token: string; updatedAt: number };

/** Accepts a pasted personal access token but rejects whitespace or control characters. */
export function validGitHubToken(value: string): boolean {
	return value.length >= 8 && value.length <= 512 && /^[\x21-\x7e]+$/.test(value);
}

export class GitHubStore {
	readonly #dir: string;
	readonly #path: string;
	readonly #now: () => number;

	constructor(dataDir: string, now: () => number = Date.now) {
		this.#dir = join(dataDir, "pi");
		this.#path = join(this.#dir, "github.json");
		this.#now = now;
	}

	status(): GitHubStatus {
		const credential = this.#read();
		return credential
			? { configured: true, updatedAt: credential.updatedAt }
			: { configured: false, updatedAt: null };
	}

	token(): string | undefined {
		return this.#read()?.token;
	}

	save(token: string): GitHubStatus {
		const credential: Credential = { token, updatedAt: this.#now() };
		mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
		const tmp = `${this.#path}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(credential)}\n`, { mode: 0o600, flush: true });
		renameSync(tmp, this.#path);
		return { configured: true, updatedAt: credential.updatedAt };
	}

	clear(): GitHubStatus {
		rmSync(this.#path, { force: true });
		return { configured: false, updatedAt: null };
	}

	#read(): Credential | undefined {
		if (!existsSync(this.#path)) return;
		try {
			const parsed = JSON.parse(readFileSync(this.#path, "utf8")) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
			const { token, updatedAt } = parsed as Record<string, unknown>;
			if (typeof token !== "string" || !validGitHubToken(token)) return;
			return { token, updatedAt: typeof updatedAt === "number" && Number.isFinite(updatedAt) ? updatedAt : 0 };
		} catch {
			return;
		}
	}
}
