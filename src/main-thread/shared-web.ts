// Authenticates the public entrance and streams each request to its account's private socket.
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { AdminControlPlane } from "./admin-http.ts";
import type { AdminModelStore } from "./admin-model-store.ts";
import type { SharedWebAuthStore } from "./shared-web-auth-store.ts";
import { serveChat } from "./web.ts";
import { pageBinding, WebAuth } from "./web-auth.ts";

const forwardingHeaders = [
	"content-type",
	"content-length",
	"origin",
	"sec-fetch-site",
	"x-upload-request",
	"x-filename",
];
const responseHeaders = [
	"content-type",
	"content-length",
	"content-disposition",
	"cache-control",
	"x-content-type-options",
	"content-security-policy",
	"x-accel-buffering",
];

export async function listenSharedWeb(
	store: SharedWebAuthStore,
	origin: string,
	backends: ReadonlyMap<string, string>,
	address: string | number,
	options: { adminStore?: AdminModelStore } = {},
) {
	const auth = new WebAuth(store, origin, Date.now, "shared");
	const adminControl = options.adminStore ? new AdminControlPlane(store, options.adminStore, backends) : undefined;
	const host = new URL(origin).host;
	const server = createServer((request, response) => {
		void route(request, response).catch(() => unavailable(response));
	});
	server.once("close", () => adminControl?.close());
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		const listening = () => {
			server.off("error", reject);
			resolve();
		};
		if (typeof address === "string") server.listen(address, listening);
		else server.listen(address, "127.0.0.1", listening);
	});
	adminControl?.start();
	return server;

	async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const session = await auth.authorize(request, response);
		if (!session) return;
		const url = request.url ?? "";
		const path = url.split("?", 1)[0];
		const binding = pageBinding(session.digest);
		const prefix = `/_session/${binding}`;
		if (!url.startsWith(`${prefix}/api/`)) {
			if (request.method === "GET" && path === "/admin" && session.username !== "assistant") {
				forbidden(response, "仅管理员可访问管理后台。");
				return;
			}
			if (request.method === "GET" && serveChat(path, response, binding)) return;
			response.writeHead(404).end();
			return;
		}
		const apiUrl = url.slice(prefix.length);
		const apiPath = apiUrl.split("?", 1)[0];
		if (request.method === "GET" && apiPath === "/api/session") {
			response
				.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
				.end(JSON.stringify({ username: session.username, isAdmin: session.username === "assistant" }));
			return;
		}
		if (apiPath === "/api/admin" || apiPath.startsWith("/api/admin/")) {
			if (session.username !== "assistant") {
				forbidden(response, "仅管理员可执行此操作。");
				return;
			}
			if (!adminControl) return unavailable(response);
			await adminControl.handleRequest(request, response, apiPath);
			return;
		}
		const socket = backends.get(session.username);
		if (!socket || !auth.isCurrent(session)) return unavailable(response);
		if (adminControl) await adminControl.ensureSynced(session.username);
		auth.watch(session, response);
		proxy(request, response, socket, apiUrl, host);
	}
}

function proxy(
	request: IncomingMessage,
	response: ServerResponse,
	socketPath: string,
	path: string,
	host: string,
): void {
	const upstream = httpRequest(
		{
			socketPath,
			path,
			method: request.method,
			headers: { ...selectedHeaders(request, forwardingHeaders), host },
			agent: false,
		},
		(incoming) => {
			if (response.destroyed) return incoming.destroy();
			incoming.on("error", () => unavailable(response));
			response.writeHead(incoming.statusCode ?? 502, selectedHeaders(incoming, responseHeaders));
			incoming.pipe(response);
		},
	);
	upstream.on("error", () => unavailable(response));
	response.once("close", () => upstream.destroy());
	request.pipe(upstream);
}

function selectedHeaders(request: IncomingMessage, names: string[]): Record<string, string> {
	const result: Record<string, string> = {};
	for (const name of names) {
		const value = request.headers[name];
		if (typeof value === "string") result[name] = value;
	}
	return result;
}

function forbidden(response: ServerResponse, error: string): void {
	if (response.destroyed || response.writableEnded) return;
	response
		.writeHead(403, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
		.end(JSON.stringify({ error }));
}

function unavailable(response: ServerResponse): void {
	if (response.destroyed || response.writableEnded) return;
	if (response.headersSent) response.destroy();
	else
		response
			.writeHead(503, { "Content-Type": "application/json; charset=utf-8" })
			.end(JSON.stringify({ error: "当前助理暂时不可用。" }));
}
