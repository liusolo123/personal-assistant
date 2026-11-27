// Authenticates the public entrance and streams each request to its account's private socket.
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect as connectSocket } from "node:net";
import type { Duplex } from "node:stream";
import { AdminControlPlane } from "./admin-http.ts";
import type { AdminModelStore } from "./admin-model-store.ts";
import { ClientAuth } from "./client-auth.ts";
import type { SharedWebAuthStore } from "./shared-web-auth-store.ts";
import { serveChat } from "./web.ts";
import { pageBinding, WebAuth } from "./web-auth.ts";
import { rejectUpgrade } from "./ws-server.ts";

const forwardingHeaders = [
	"content-type",
	"content-length",
	"origin",
	"sec-fetch-site",
	"x-upload-request",
	"x-filename",
	"last-event-id",
];
const upgradeHeaders = [
	"upgrade",
	"connection",
	"sec-websocket-key",
	"sec-websocket-version",
	"sec-websocket-protocol",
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
	const clientAuth = new ClientAuth(store, Date.now);
	const adminControl = options.adminStore
		? new AdminControlPlane(store, options.adminStore, backends, (username) => clientAuth.revokeUser(username))
		: undefined;
	const host = new URL(origin).host;
	const server = createServer((request, response) => {
		void route(request, response).catch(() => unavailable(response));
	});
	server.on("upgrade", (request, socket, head) => {
		void routeUpgrade(request, socket, head).catch(() =>
			rejectUpgrade(socket, 503, { code: "unavailable", error: "当前助理暂时不可用。" }),
		);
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
		const rawUrl = request.url ?? "";
		const rawPath = rawUrl.split("?", 1)[0];
		if (rawPath === "/api/client" || rawPath.startsWith("/api/client/")) {
			await routeClient(request, response, rawUrl, rawPath);
			return;
		}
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

	async function routeClient(
		request: IncomingMessage,
		response: ServerResponse,
		url: string,
		path: string,
	): Promise<void> {
		if (await clientAuth.handleManagement(request, response, path)) return;
		if (path !== "/api/client/v1" && !path.startsWith("/api/client/v1/")) {
			response
				.writeHead(404, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
				.end(JSON.stringify({ error: "客户端接口不存在。" }));
			return;
		}
		const session = clientAuth.authenticate(request);
		if (!session) {
			response
				.writeHead(401, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
				.end(JSON.stringify({ error: "设备未登录或令牌已失效。" }));
			return;
		}
		const apiUrl = `/api${url.slice("/api/client/v1".length)}`;
		const apiPath = apiUrl.split("?", 1)[0];
		if (apiPath === "/api/admin" || apiPath.startsWith("/api/admin/")) {
			forbidden(response, "客户端接口不支持管理后台操作。");
			return;
		}
		if (request.method === "GET" && apiPath === "/api/session") {
			response
				.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
				.end(
					JSON.stringify({
						username: session.device.username,
						isAdmin: false,
						deviceId: session.device.id,
					}),
				);
			return;
		}
		const socket = backends.get(session.device.username);
		if (!socket || !clientAuth.isCurrent(session.digest)) return unavailable(response);
		if (adminControl) await adminControl.ensureSynced(session.device.username);
		clientAuth.watch(session, response);
		proxy(request, response, socket, apiUrl, host);
	}

	async function routeUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
		const rawUrl = request.url ?? "";
		const rawPath = rawUrl.split("?", 1)[0];
		if (rawPath !== "/api/client/v1/voice") {
			rejectUpgrade(socket, 404, { code: "not_found", error: "升级接口不存在。" });
			return;
		}
		const session = clientAuth.authenticate(request);
		if (!session) {
			rejectUpgrade(socket, 401, { code: "unauthorized", error: "设备未登录或令牌已失效。" });
			return;
		}
		const backendSocket = backends.get(session.device.username);
		if (!backendSocket || !clientAuth.isCurrent(session.digest)) {
			rejectUpgrade(socket, 503, { code: "unavailable", error: "当前助理暂时不可用。" });
			return;
		}
		if (adminControl) await adminControl.ensureSynced(session.device.username);
		if (socket.destroyed || !clientAuth.isCurrent(session.digest)) {
			rejectUpgrade(socket, 401, { code: "unauthorized", error: "设备未登录或令牌已失效。" });
			return;
		}
		const apiUrl = `/api${rawUrl.slice("/api/client/v1".length)}`;
		if (/[\r\n]/.test(apiUrl)) {
			rejectUpgrade(socket, 400, { code: "invalid_upgrade", error: "无效的升级路径。" });
			return;
		}
		clientAuth.watch(session, socket);
		tunnelUpgrade(request, socket, head, backendSocket, apiUrl, host);
	}
}

function tunnelUpgrade(
	request: IncomingMessage,
	clientSocket: Duplex,
	head: Buffer,
	socketPath: string,
	path: string,
	host: string,
): void {
	const upstream = connectSocket(socketPath);
	let connected = false;
	upstream.once("connect", () => {
		connected = true;
		if (clientSocket.destroyed) {
			upstream.destroy();
			return;
		}
		const lines = [`GET ${path} HTTP/1.1`, `Host: ${host}`];
		for (const name of upgradeHeaders) {
			const value = request.headers[name];
			if (typeof value === "string" && !/[\r\n]/.test(value)) {
				lines.push(`${name}: ${value}`);
			}
		}
		upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
		if (head.byteLength > 0) upstream.write(head);
		clientSocket.pipe(upstream);
		upstream.pipe(clientSocket);
	});
	upstream.on("error", () => {
		if (!connected) rejectUpgrade(clientSocket, 503, { code: "unavailable", error: "当前助理暂时不可用。" });
		else clientSocket.destroy();
	});
	clientSocket.on("error", () => upstream.destroy());
	clientSocket.once("end", () => upstream.destroy());
	clientSocket.once("close", () => upstream.destroy());
	upstream.once("end", () => clientSocket.destroy());
	upstream.once("close", () => clientSocket.destroy());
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
