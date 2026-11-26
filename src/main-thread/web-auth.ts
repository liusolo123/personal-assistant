// Authorizes every web route before it can access threads or attachments.
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { serveChat, serveLogin } from "./web.ts";
import type { WebAuthStore } from "./web-auth-store.ts";

const cookieName = "__Host-assistant-session";
const rememberedSeconds = 30 * 24 * 60 * 60;
const ordinarySeconds = 12 * 60 * 60;
const retryWindow = 5 * 60_000;
const maxFailures = 8;
const maxSources = 1024;

type Session = { digest: string; expiresAt: number; username: string };
type Attempts = { failures: number; until: number };
type Store = Pick<WebAuthStore, "configured" | "issue" | "session" | "remove" | "prune">;

export class WebAuth {
	readonly #store: Store;
	readonly #origin: string;
	readonly #now: () => number;
	readonly #mode: "single" | "shared";
	readonly #attempts = new Map<string, Attempts>();
	readonly #streams = new Map<string, Set<ServerResponse>>();
	#verifying = false;

	constructor(store: Store, origin: string, now = Date.now, mode: "single" | "shared" = "single") {
		if (!store.configured()) throw new Error("web login password is not configured");
		this.#store = store;
		this.#origin = origin;
		this.#now = now;
		this.#mode = mode;
	}

	async authorize(request: IncomingMessage, response: ServerResponse): Promise<Session | false> {
		let path = (request.url ?? "").split("?", 1)[0];
		const method = request.method;
		const digest = cookieDigest(request.headers.cookie);
		const saved = digest ? this.#store.session(digest, this.#now()) : undefined;
		const session = digest && saved ? { digest, ...saved } : undefined;
		response.setHeader("Cache-Control", "no-store");
		if (this.#mode === "shared") {
			const scoped = /^\/_session\/([a-f0-9]{64})(\/.*)$/.exec(path);
			if (scoped) {
				if (!session || pageBinding(session.digest) !== scoped[1]) {
					reply(response, 401, "登录已更改，请重新打开页面。");
					return false;
				}
				path = scoped[2];
				if (path !== "/logout" && path !== "/auth/session" && !path.startsWith("/api/")) {
					reply(response, 404, "页面不存在。");
					return false;
				}
			} else if (path.startsWith("/api/") || path === "/auth/session" || path === "/logout") {
				reply(response, 401, "请重新打开页面。");
				return false;
			}
		}
		if (path === "/login.css" && method === "GET") {
			serveChat(path, response);
			return false;
		}

		if (path === "/login" && method === "GET") {
			const query = new URLSearchParams(request.url?.split("?", 2)[1]);
			const next = pageDestination(query.get("next"));
			if (session) redirect(response, next);
			else serveLogin(response, 200, next);
			return false;
		}
		if (path === "/login" && method === "POST") {
			if (this.#sameOrigin(request)) await this.#login(request, response, session);
			else reply(response, 403, "来源不允许。");
			return false;
		}
		if (path === "/logout" && method === "POST") {
			if (this.#sameOrigin(request)) {
				if (digest) this.#revoke(digest);
				response.setHeader("Set-Cookie", sessionCookie("", 0));
				redirect(response, "/login");
			} else reply(response, 403, "来源不允许。");
			return false;
		}
		if (!session) {
			if (
				method === "GET" &&
				(path === "/" || path === "/goals" || path === "/tasks" || path === "/memory" || path === "/admin")
			) {
				redirect(response, path === "/" ? "/login" : `/login?next=${encodeURIComponent(path)}`);
			} else reply(response, 401, "请先登录。");
			return false;
		}
		if (path === "/auth/session" && method === "GET") {
			response.writeHead(204).end();
			return false;
		}
		if (method !== "GET" && method !== "HEAD" && !this.#sameOrigin(request)) {
			reply(response, 403, "来源不允许。");
			return false;
		}
		return session;
	}

	watch(session: Session, response: ServerResponse): () => boolean {
		const { digest, expiresAt } = session;
		const streams = this.#streams.get(digest) ?? new Set();
		this.#streams.set(digest, streams);
		streams.add(response);
		let timer: NodeJS.Timeout;
		const expire = () => {
			const remaining = expiresAt - this.#now();
			if (remaining <= 0 || !this.isCurrent(session)) {
				if (this.#mode === "shared") response.destroy();
				else response.end();
			} else timer = setTimeout(expire, Math.min(remaining, this.#mode === "shared" ? 1000 : 2_147_483_647));
		};
		response.once("close", () => {
			clearTimeout(timer);
			streams.delete(response);
			if (streams.size === 0) this.#streams.delete(digest);
		});
		expire();
		return () => this.isCurrent(session);
	}

	isCurrent(session: Session): boolean {
		return this.#store.session(session.digest, this.#now()) !== undefined;
	}

	#sameOrigin(request: IncomingMessage): boolean {
		const { origin, "sec-fetch-site": fetchSite } = request.headers;
		return fetchSite !== "cross-site" && (origin ? origin === this.#origin : fetchSite === "same-origin");
	}

	async #login(request: IncomingMessage, response: ServerResponse, previous: Session | undefined): Promise<void> {
		const body = await loginForm(request, response);
		if (!body) return;
		const { next, remember, username, password } = body;
		const now = this.#now();
		for (const [source, attempts] of this.#attempts) if (attempts.until <= now) this.#attempts.delete(source);
		// Nginx overwrites this header; the application listener is loopback-only.
		const peer = request.headers["x-assistant-client-ip"] ?? request.socket.remoteAddress ?? "unknown";
		const address = typeof peer === "string" && peer.length <= 64 ? peer : "unknown";
		const key = this.#attempts.has(address) || this.#attempts.size < maxSources ? address : "overflow";
		const attempts = this.#attempts.get(key) ?? { failures: 0, until: now + retryWindow };
		if (attempts.failures >= maxFailures || this.#verifying) {
			const wait = attempts.failures >= maxFailures ? Math.ceil((attempts.until - now) / 1000) : 2;
			response.setHeader("Retry-After", wait);
			return serveLogin(response, 429, next, "登录尝试过多，请稍后再试。", remember);
		}
		this.#verifying = true;
		const token = randomBytes(32).toString("base64url");
		const seconds = remember ? rememberedSeconds : ordinarySeconds;
		try {
			this.#store.prune(now);
			if (!(await this.#store.issue({ username, password }, hashToken(token), () => this.#now() + seconds * 1000))) {
				attempts.failures++;
				this.#attempts.set(key, attempts);
				return serveLogin(response, 401, next, "账号或密码不正确。", remember);
			}
			this.#attempts.delete(key);
			if (previous) this.#revoke(previous.digest);
			response.setHeader("Set-Cookie", sessionCookie(token, remember ? seconds : undefined));
			redirect(response, next);
		} finally {
			this.#verifying = false;
		}
	}

	#revoke(digest: string): void {
		this.#store.remove(digest);
		for (const response of this.#streams.get(digest) ?? []) {
			if (this.#mode === "shared") response.destroy();
			else response.end();
		}
	}
}

async function loginForm(request: IncomingMessage, response: ServerResponse) {
	if (request.headers["content-type"]?.split(";", 1)[0] !== "application/x-www-form-urlencoded") {
		reply(response, 415, "请使用登录表单。");
		return;
	}
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const part of request.iterator({ destroyOnReturn: false })) {
		const chunk = part as Buffer;
		size += chunk.length;
		if (size > 4096) {
			request.resume();
			reply(response, 413, "登录表单过长。");
			return;
		}
		chunks.push(chunk);
	}
	const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
	const username = form.get("username") ?? "";
	const password = form.get("password") ?? "";
	const remember = form.get("remember") === "yes";
	const next = pageDestination(form.get("next"));
	if (username.length > 64 || Buffer.byteLength(password) > 1024 || !username || !password) {
		serveLogin(response, 400, next, "请输入有效的账号和密码。", remember);
		return;
	}
	return { username, password, remember, next };
}

function cookieDigest(header: string | undefined): string | undefined {
	const token = header
		?.split(";")
		.find((part) => part.trimStart().startsWith(`${cookieName}=`))
		?.trim()
		.slice(cookieName.length + 1);
	return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? hashToken(token) : undefined;
}

function hashToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

// A page binding is not a bearer credential and cannot be used as a stored session digest.
export function pageBinding(digest: string): string {
	return createHash("sha256").update(`page:${digest}`).digest("hex");
}

function sessionCookie(token: string, seconds: number | undefined): string {
	return `${cookieName}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax${seconds === undefined ? "" : `; Max-Age=${seconds}`}`;
}

function pageDestination(value: string | null): "/" | "/goals" | "/tasks" | "/memory" | "/admin" {
	return value === "/goals" || value === "/tasks" || value === "/memory" || value === "/admin" ? value : "/";
}

function redirect(response: ServerResponse, destination: string): void {
	response.writeHead(303, { Location: destination }).end();
}

function reply(response: ServerResponse, status: number, error: string): void {
	response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify({ error }));
}
