// Authenticates the public entrance and streams each request to its account's private socket.
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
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
) {
	const auth = new WebAuth(store, origin, Date.now, "shared");
	const host = new URL(origin).host;
	const server = createServer((request, response) => {
		void route(request, response).catch(() => unavailable(response));
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		const listening = () => {
			server.off("error", reject);
			resolve();
		};
		if (typeof address === "string") server.listen(address, listening);
		else server.listen(address, "127.0.0.1", listening);
	});
	return server;

	async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const session = await auth.authorize(request, response);
		if (!session) return;
		const url = request.url ?? "";
		const binding = pageBinding(session.digest);
		const prefix = `/_session/${binding}`;
		if (!url.startsWith(`${prefix}/api/`)) {
			if (request.method === "GET" && serveChat(url.split("?", 1)[0], response, binding)) return;
			response.writeHead(404).end();
			return;
		}
		const socket = backends.get(session.username);
		if (!socket || !auth.isCurrent(session)) return unavailable(response);
		auth.watch(session, response);
		proxy(request, response, socket, url.slice(prefix.length), host);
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

function unavailable(response: ServerResponse): void {
	if (response.destroyed || response.writableEnded) return;
	if (response.headersSent) response.destroy();
	else
		response
			.writeHead(503, { "Content-Type": "application/json; charset=utf-8" })
			.end(JSON.stringify({ error: "当前助理暂时不可用。" }));
}
