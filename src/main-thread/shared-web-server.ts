// Starts the shared entrance without access to either user's assistant data.
import { chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { AdminModelStore } from "./admin-model-store.ts";
import { listenSharedWeb } from "./shared-web.ts";
import { SharedWebAuthStore } from "./shared-web-auth-store.ts";

const origin = process.env.ASSISTANT_WEB_ORIGIN;
const database = process.env.ASSISTANT_SHARED_AUTH_DB;
const adminDatabase = process.env.ASSISTANT_ADMIN_DB;
const socket = process.env.ASSISTANT_SHARED_WEB_SOCKET;
const assistant = process.env.ASSISTANT_PRIMARY_SOCKET;
const lxy = process.env.ASSISTANT_LXY_SOCKET;
if (
	!origin ||
	new URL(origin).origin !== origin ||
	!origin.startsWith("https://") ||
	!database?.startsWith("/") ||
	(adminDatabase !== undefined && !adminDatabase.startsWith("/")) ||
	!socket?.startsWith("/") ||
	!assistant?.startsWith("/") ||
	!lxy?.startsWith("/") ||
	new Set([socket, assistant, lxy]).size !== 3
) {
	throw new Error("Shared web entrance requires a canonical HTTPS origin and distinct private sockets");
}

const store = new SharedWebAuthStore(database);
const adminStore = new AdminModelStore(adminDatabase ?? join(dirname(database), "admin.db"));
const server = await listenSharedWeb(
	store,
	origin,
	new Map([
		["assistant", assistant],
		["lxy", lxy],
	]),
	socket,
	{ adminStore },
);
chmodSync(socket, 0o660);
const shutdown = () => {
	server.close(() => {
		adminStore.close();
		store.close();
	});
	server.closeAllConnections();
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
