// Writes a web password verifier from stdin and revokes every existing browser session.
import { readFileSync } from "node:fs";
import { WebAuthStore } from "../src/main-thread/web-auth-store.ts";

const path = process.argv[2];
if (!path) throw new Error("web auth database path is required");
process.umask(0o077);
const password = readFileSync(0, "utf8");
if (
	[...password].length < 9 ||
	!/[A-Za-z]/.test(password) ||
	!/[0-9]/.test(password) ||
	Buffer.byteLength(password) > 1024
) {
	console.error(
		"Use at least 9 characters, including an English letter and a digit, and at most 1024 UTF-8 bytes. Nothing changed.",
	);
	process.exit(1);
}
const store = new WebAuthStore(path);
try {
	await store.setPassword(password);
} finally {
	store.close();
}
console.log("Web password installed. All existing web sessions were revoked.");
