// Starts the main thread HTTP service using the published Pi SDK.
import { chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { configuredSearch } from "./anysearch.ts";
import { listenMainThread } from "./http.ts";
import { ThreadDirectory } from "./thread-directory.ts";
import { configuredVoice } from "./voice-config.ts";
import { WebAuth } from "./web-auth.ts";
import { WebAuthStore } from "./web-auth-store.ts";

try {
	const rawPort = process.env.PORT ?? "4173";
	const port = Number(rawPort);
	if (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port > 65535) throw new Error("invalid PORT");
	const dataDir = process.env.ASSISTANT_DATA_DIR ?? join(homedir(), ".pi", "personal-assistant");
	const webOrigin = process.env.ASSISTANT_WEB_ORIGIN;
	const socket = process.env.ASSISTANT_BACKEND_SOCKET;
	if (socket !== undefined && (!socket.startsWith("/") || webOrigin !== undefined)) {
		throw new Error("A private backend needs an absolute socket path and no web origin");
	}
	if (webOrigin !== undefined && (new URL(webOrigin).origin !== webOrigin || !webOrigin.startsWith("https://"))) {
		throw new Error("ASSISTANT_WEB_ORIGIN must be a canonical HTTPS origin without a trailing slash");
	}
	const store = webOrigin ? new WebAuthStore(join(dataDir, "web-auth.db")) : undefined;
	const auth = store && webOrigin ? new WebAuth(store, webOrigin) : undefined;
	const directory = await ThreadDirectory.open({
		dataDir,
		search: auth || socket ? configuredSearch(process.env) : undefined,
		enableWorkspaceTools: process.env.ASSISTANT_WORKSPACE_TOOLS === "1",
		timeZone: process.env.ASSISTANT_TIME_ZONE,
		onFatal(error) {
			console.error("assistant: main thread worker failed", error);
			process.exit(1);
		},
	});
	// The shared entrance authenticates requests before forwarding them over an OS-protected socket.
	const server = await listenMainThread(directory, socket ?? port, auth, {
		trustProxyAuth: socket !== undefined,
		voice: configuredVoice(process.env),
	});
	if (socket) chmodSync(socket, 0o660);
	const address = server.address();
	console.log(
		`assistant: listening on ${typeof address === "string" ? address : `http://127.0.0.1:${address?.port ?? port}`}`,
	);
	directory.resume();
	const shutdown = () => {
		server.close();
		void directory
			.close()
			.then(() => process.exit(0))
			.catch((error: unknown) => {
				console.error("assistant: shutdown failed", error);
				process.exit(1);
			});
	};
	process.once("SIGINT", shutdown);
	process.once("SIGTERM", shutdown);
} catch (error) {
	console.error("assistant: startup failed", error);
	process.exit(1);
}
