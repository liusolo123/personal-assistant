// Stores the web password verifier and revocable browser sessions separately from chat data.
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const passwordCost = { N: 1 << 17, r: 8, p: 1, maxmem: 160 * 1024 * 1024 };
const keyBytes = 64;

export class WebAuthStore {
	readonly #db: DatabaseSync;

	constructor(path: string) {
		this.#db = new DatabaseSync(path);
		try {
			this.#db.exec(`
				PRAGMA busy_timeout = 5000;
				CREATE TABLE IF NOT EXISTS web_password (
					id INTEGER PRIMARY KEY CHECK (id = 1),
					salt BLOB NOT NULL,
					verifier BLOB NOT NULL
				) STRICT;
				CREATE TABLE IF NOT EXISTS web_session (
					digest TEXT PRIMARY KEY,
					expires_at INTEGER NOT NULL
				) STRICT;
				CREATE INDEX IF NOT EXISTS web_session_expiry ON web_session(expires_at);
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
		return this.#db.prepare("SELECT 1 FROM web_password WHERE id = 1").get() !== undefined;
	}

	async setPassword(password: string): Promise<void> {
		const salt = randomBytes(32);
		const verifier = await derive(password, salt);
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			this.#db.prepare("INSERT OR REPLACE INTO web_password VALUES (1, ?, ?)").run(salt, verifier);
			this.#db.exec("DELETE FROM web_session; COMMIT");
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
		// The strict table declares both returned values BLOBs.
		const account = this.#db.prepare("SELECT salt, verifier FROM web_password WHERE id = 1").get() as
			| { salt: Uint8Array; verifier: Uint8Array }
			| undefined;
		if (!account) throw new Error("web login is not configured");
		const matches = timingSafeEqual(await derive(candidate.password, account.salt), account.verifier);
		if (!matches || candidate.username !== "assistant") return false;
		// A password rotation during scrypt must not grant a session with the old password.
		return (
			this.#db
				.prepare("INSERT INTO web_session SELECT ?, ? FROM web_password WHERE id = 1 AND salt = ?")
				.run(digest, expires(), account.salt).changes === 1
		);
	}

	expiry(digest: string, now: number): number | undefined {
		return this.#db.prepare("SELECT expires_at FROM web_session WHERE digest = ? AND expires_at > ?").get(digest, now)
			?.expires_at as number | undefined;
	}

	session(digest: string, now: number): { username: string; expiresAt: number } | undefined {
		const expiresAt = this.expiry(digest, now);
		return expiresAt === undefined ? undefined : { username: "assistant", expiresAt };
	}

	remove(digest: string): void {
		this.#db.prepare("DELETE FROM web_session WHERE digest = ?").run(digest);
	}

	prune(now: number): void {
		this.#db.prepare("DELETE FROM web_session WHERE expires_at <= ?").run(now);
	}
}

export function derive(password: string, salt: Uint8Array): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		scrypt(password, salt, keyBytes, passwordCost, (error, key) => (error ? reject(error) : resolve(key)));
	});
}
