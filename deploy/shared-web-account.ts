// Administers the private authentication database without printing credentials.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { SharedWebAuthStore } from "../src/main-thread/shared-web-auth-store.ts";

process.umask(0o077);
const [action, path, argument] = process.argv.slice(2);
if (!path?.startsWith("/")) throw new Error("An absolute authentication database path is required");
if (action === "revoke-legacy") {
	const legacy = new DatabaseSync(path);
	try {
		legacy.exec("DELETE FROM web_session");
	} finally {
		legacy.close();
	}
} else {
	const store = new SharedWebAuthStore(path);
	try {
		if (action === "import-assistant" && argument?.startsWith("/")) store.importAssistant(argument);
		else if (argument === "assistant" || argument === "lxy") {
			if (action === "set-password") {
				const password = readFileSync(0, "utf8");
				if (
					password.length < 9 ||
					Buffer.byteLength(password) > 1024 ||
					!/[A-Za-z]/.test(password) ||
					!/[0-9]/.test(password)
				) {
					throw new Error("Use at least 9 characters including a letter and digit, at most 1024 UTF-8 bytes");
				}
				await store.setPassword(argument, password);
			} else if (action === "enable" || action === "disable") store.setAccess(argument, action);
			else throw new Error("Invalid account action");
		} else throw new Error("Invalid account action or account");
	} finally {
		store.close();
	}
}
