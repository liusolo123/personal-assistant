// Serves only the new chat assets; neither runtime data nor the legacy shell is routable.
import { existsSync, readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";

const assets = new Map([
	["/", { name: "dist/index.html", type: "text/html" }],
	["/login.css", { name: "login.css", type: "text/css" }],
	["/web-session.js", { name: "web-session.js", type: "text/javascript" }],
	["/memory", { name: "dist/index.html", type: "text/html" }],
	["/goals", { name: "dist/index.html", type: "text/html" }],
	["/tasks", { name: "dist/index.html", type: "text/html" }],
	["/admin", { name: "dist/index.html", type: "text/html" }],
]);

const builtAsset = /^\/assets\/([a-zA-Z0-9._-]+\.(js|css|woff2|woff|ttf))$/;
const builtAssetTypes: Record<string, string> = {
	js: "text/javascript",
	css: "text/css",
	woff2: "font/woff2",
	woff: "font/woff",
	ttf: "font/ttf",
};

export function serveChat(path: string, response: ServerResponse, binding?: string): boolean {
	const built = builtAsset.exec(path);
	if (built) {
		const file = new URL(`../../web/main-chat/dist/assets/${built[1]}`, import.meta.url);
		if (!existsSync(file)) return false;
		serveAsset(response, 200, builtAssetTypes[built[2]] ?? "application/octet-stream", readFileSync(file));
		return true;
	}
	const asset = assets.get(path);
	if (!asset) return false;
	const file = new URL(`../../web/main-chat/${asset.name}`, import.meta.url);
	const body =
		binding && asset.type === "text/html"
			? readFileSync(file, "utf8")
					.replace("<head>", `<head>\n\t\t<meta name="assistant-session" content="${binding}" />`)
					.replace('action="/logout"', `action="/_session/${binding}/logout"`)
			: readFileSync(file);
	serveAsset(response, 200, asset.type, body);
	return true;
}

export function serveLogin(
	response: ServerResponse,
	status: number,
	next: "/" | "/goals" | "/tasks" | "/memory" | "/admin",
	notice = "",
	remember = false,
): void {
	const body = readFileSync(new URL("../../web/main-chat/login.html", import.meta.url), "utf8")
		.replace("{{next}}", next)
		.replace(" data-remember", remember ? " checked" : "")
		.replace("<!-- login-error -->", () =>
			notice ? `<p class="error" role="alert">${notice.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</p>` : "",
		);
	serveAsset(response, status, "text/html", body);
}

function serveAsset(response: ServerResponse, status: number, type: string, body: string | Buffer): void {
	response.writeHead(status, {
		"Content-Type": `${type}; charset=utf-8`,
		"Cache-Control": response.hasHeader("Cache-Control") ? "no-store" : "no-cache",
		"X-Content-Type-Options": "nosniff",
		"Content-Security-Policy":
			"default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
	});
	response.end(body);
}
