// Stores account-bound sessions for the shared web entrance.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { derive } from "./web-auth-store.ts";

type Verifier = { salt: Uint8Array; verifier: Uint8Array };
const dummySalt = randomBytes(32);

export class SharedWebAuthStore {
	readonly #db: DatabaseSync;

	constructor(path: string) {
		this.#db = new DatabaseSync(path);
		try {
			this.#db.exec(`
				PRAGMA busy_timeout = 5000;
				CREATE TABLE IF NOT EXISTS account (
					username TEXT PRIMARY KEY, salt BLOB NOT NULL, verifier BLOB NOT NULL,
					enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))
				) STRICT;
				CREATE TABLE IF NOT EXISTS login (
					digest TEXT PRIMARY KEY, username TEXT NOT NULL REFERENCES account(username), expires_at INTEGER NOT NULL
				) STRICT;
				CREATE INDEX IF NOT EXISTS login_expiry ON login(expires_at);
			`);
		} catch (error) {
			this.#db.close();
			throw error;
		}
	}

	close(): void {
		this.#db.close();
	}

	configured(): boolean {
		return this.#db.prepare("SELECT 1 FROM account WHERE username = 'assistant' AND enabled = 1").get() !== undefined;
	}

	importAssistant(path: string): void {
		const legacy = new DatabaseSync(path, { readOnly: true });
		try {
			// The legacy strict table stores the same scrypt verifier. Never import its sessions.
			const account = legacy.prepare("SELECT salt, verifier FROM web_password WHERE id = 1").get() as
				| Verifier
				| undefined;
			if (!account) throw new Error("Legacy assistant password is missing");
			this.#db
				.prepare("INSERT INTO account (username, salt, verifier) VALUES ('assistant', ?, ?)")
				.run(account.salt, account.verifier);
		} finally {
			legacy.close();
		}
	}

	async setPassword(username: string, password: string): Promise<void> {
		const salt = randomBytes(32);
		const verifier = await derive(password, salt);
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			this.#db
				.prepare(`INSERT INTO account (username, salt, verifier) VALUES (?, ?, ?)
				ON CONFLICT(username) DO UPDATE SET salt = excluded.salt, verifier = excluded.verifier`)
				.run(username, salt, verifier);
			this.#db.prepare("DELETE FROM login WHERE username = ?").run(username);
			this.#db.exec("COMMIT");
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
	}

	setAccess(username: string, mode: "enable" | "disable"): void {
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			const update = this.#db
				.prepare("UPDATE account SET enabled = ? WHERE username = ?")
				.run(mode === "enable" ? 1 : 0, username);
			if (update.changes !== 1) throw new Error("Account does not exist");
			if (mode === "disable") this.#db.prepare("DELETE FROM login WHERE username = ?").run(username);
			this.#db.exec("COMMIT");
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
	}

	async issue(
		candidate: { username: string; password: string },
		digest: string,
		expires: () => number,
	): Promise<boolean> {
		// Strict BLOB columns contain the scrypt account verifier.
		const account = this.#db
			.prepare("SELECT salt, verifier FROM account WHERE username = ? AND enabled = 1")
			.get(candidate.username) as Verifier | undefined;
		const key = await derive(candidate.password, account?.salt ?? dummySalt);
		if (!account || !timingSafeEqual(key, account.verifier)) return false;
		// Recheck the verified account after hashing: an administrator can rotate or disable it meanwhile.
		return (
			this.#db
				.prepare(`INSERT INTO login SELECT ?, username, ? FROM account
			WHERE username = ? AND enabled = 1 AND salt = ?`)
				.run(digest, expires(), candidate.username, account.salt).changes === 1
		);
	}

	session(digest: string, now: number): { username: string; expiresAt: number } | undefined {
		return this.#db
			.prepare(`SELECT login.username, expires_at AS expiresAt FROM login JOIN account USING (username)
			WHERE digest = ? AND expires_at > ? AND enabled = 1`)
			.get(digest, now) as { username: string; expiresAt: number } | undefined;
	}

	remove(digest: string): void {
		this.#db.prepare("DELETE FROM login WHERE digest = ?").run(digest);
	}

	prune(now: number): void {
		this.#db.prepare("DELETE FROM login WHERE expires_at <= ?").run(now);
	}

	listAccounts(): { username: string; enabled: boolean }[] {
		return (
			this.#db.prepare("SELECT username, enabled FROM account ORDER BY username ASC").all() as {
				username: string;
				enabled: 0 | 1;
			}[]
		).map((row) => ({ username: row.username, enabled: row.enabled === 1 }));
	}

	async verifyPassword(username: string, password: string): Promise<boolean> {
		const account = this.#db
			.prepare("SELECT salt, verifier FROM account WHERE username = ? AND enabled = 1")
			.get(username) as Verifier | undefined;
		const key = await derive(password, account?.salt ?? dummySalt);
		return Boolean(account && timingSafeEqual(key, account.verifier));
	}
}
