// Serves the approved shell from web/; only the three known files are reachable.
import { readFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { extname } from "node:path";

const WEB_ROOT = new URL("../../web/", import.meta.url);

const FILES = new Map([
	["/", "index.html"],
	["/index.html", "index.html"],
	["/app.css", "app.css"],
	["/app.js", "app.js"],
]);

const CONTENT_TYPES = new Map([
	[".html", "text/html; charset=utf-8"],
	[".css", "text/css; charset=utf-8"],
	[".js", "text/javascript; charset=utf-8"],
]);

/** Writes a shell file and returns true, or returns false when the path is not part of the shell. */
export async function serveStatic(pathname: string, response: ServerResponse): Promise<boolean> {
	const file = FILES.get(pathname);
	if (file === undefined) return false;
	const body = await readFile(new URL(file, WEB_ROOT));
	response.writeHead(200, {
		"content-type": CONTENT_TYPES.get(extname(file)) ?? "application/octet-stream",
		"cache-control": "no-store",
	});
	response.end(body);
	return true;
}
