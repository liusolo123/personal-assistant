// Authenticates native client devices with long-lived opaque bearer tokens (ADR 0037).
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DevicePlatform, DeviceTokenRecord, SharedWebAuthStore } from "./shared-web-auth-store.ts";

const retryWindow = 5 * 60_000;
const maxFailures = 8;
const maxSources = 1024;
const maxJsonBytes = 8 * 1024;
const validPlatforms = new Set<DevicePlatform>(["android", "ios", "macos", "other"]);

type Attempts = { failures: number; until: number };
export type ClientSession = { digest: string; device: DeviceTokenRecord };
export type WatchableConnection = { destroy(): unknown; once(event: "close", listener: () => void): unknown };

export class ClientAuth {
	readonly #store: SharedWebAuthStore;
	readonly #now: () => number;
	readonly #attempts = new Map<string, Attempts>();
	readonly #streamsByDigest = new Map<string, Set<WatchableConnection>>();
	readonly #streamsByUser = new Map<string, Set<WatchableConnection>>();
	#verifying = false;

	constructor(store: SharedWebAuthStore, now = Date.now) {
		this.#store = store;
		this.#now = now;
	}

	authenticate(request: IncomingMessage): ClientSession | undefined {
		const digest = bearerDigest(request.headers.authorization);
		if (!digest) return undefined;
		const device = this.#store.deviceSession(digest);
		if (!device) return undefined;
		this.#store.touchDevice(digest, this.#now());
		return { digest, device };
	}

	isCurrent(digest: string): boolean {
		return this.#store.deviceSession(digest) !== undefined;
	}

	watch(session: ClientSession, connection: WatchableConnection): void {
		const { digest, device } = session;
		const byDigest = this.#streamsByDigest.get(digest) ?? new Set();
		this.#streamsByDigest.set(digest, byDigest);
		byDigest.add(connection);
		const byUser = this.#streamsByUser.get(device.username) ?? new Set();
		this.#streamsByUser.set(device.username, byUser);
		byUser.add(connection);
		let timer: NodeJS.Timeout | undefined;
		const check = () => {
			if (!this.isCurrent(digest)) {
				connection.destroy();
			} else {
				timer = setTimeout(check, 1000);
			}
		};
		connection.once("close", () => {
			if (timer) clearTimeout(timer);
			byDigest.delete(connection);
			if (byDigest.size === 0) this.#streamsByDigest.delete(digest);
			byUser.delete(connection);
			if (byUser.size === 0) this.#streamsByUser.delete(device.username);
		});
		timer = setTimeout(check, 1000);
	}

	revokeUser(username: string): void {
		for (const response of this.#streamsByUser.get(username) ?? []) response.destroy();
	}

	#revokeDigestStreams(digest: string): void {
		for (const response of this.#streamsByDigest.get(digest) ?? []) response.destroy();
	}

	async handleManagement(request: IncomingMessage, response: ServerResponse, path: string): Promise<boolean> {
		const method = request.method ?? "GET";
		if (path === "/api/client/login") {
			if (method !== "POST") {
				reply(response, 405, { error: "不支持此请求方法。" });
				return true;
			}
			await this.#login(request, response);
			return true;
		}
		if (path === "/api/client/logout") {
			if (method !== "POST") {
				reply(response, 405, { error: "不支持此请求方法。" });
				return true;
			}
			const session = this.authenticate(request);
			if (!session) {
				reply(response, 401, { error: "设备未登录或令牌已失效。" });
				return true;
			}
			this.#store.removeDeviceByDigest(session.digest);
			this.#revokeDigestStreams(session.digest);
			response.writeHead(204, { "Cache-Control": "no-store" }).end();
			return true;
		}
		if (path === "/api/client/devices") {
			if (method !== "GET") {
				reply(response, 405, { error: "不支持此请求方法。" });
				return true;
			}
			const session = this.authenticate(request);
			if (!session) {
				reply(response, 401, { error: "设备未登录或令牌已失效。" });
				return true;
			}
			const devices = this.#store.listDevices(session.device.username).map((item) => ({
				id: item.id,
				deviceName: item.deviceName,
				platform: item.platform,
				createdAt: item.createdAt,
				lastSeenAt: item.lastSeenAt,
				current: item.id === session.device.id,
			}));
			reply(response, 200, { devices });
			return true;
		}
		const deleteMatch = /^\/api\/client\/devices\/([0-9a-f-]{36})$/.exec(path);
		if (deleteMatch) {
			if (method !== "DELETE") {
				reply(response, 405, { error: "不支持此请求方法。" });
				return true;
			}
			const session = this.authenticate(request);
			if (!session) {
				reply(response, 401, { error: "设备未登录或令牌已失效。" });
				return true;
			}
			const removedDigest = this.#store.removeDeviceById(session.device.username, deleteMatch[1]);
			if (!removedDigest) {
				reply(response, 404, { error: "设备不存在。" });
				return true;
			}
			this.#revokeDigestStreams(removedDigest);
			reply(response, 200, { id: deleteMatch[1], revoked: true });
			return true;
		}
		return false;
	}

	async #login(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const body = await readJson(request, response);
		if (body === undefined) return;
		if (!body || typeof body !== "object" || Array.isArray(body)) {
			reply(response, 400, { error: "请提供有效的登录信息。" });
			return;
		}
		const record = body as Record<string, unknown>;
		const username = typeof record.username === "string" ? record.username.trim() : "";
		const password = typeof record.password === "string" ? record.password : "";
		const deviceName = typeof record.deviceName === "string" ? record.deviceName.trim() : "";
		const platform = typeof record.platform === "string" ? record.platform.trim() : "other";
		if (
			!username ||
			username.length > 64 ||
			!password ||
			Buffer.byteLength(password) > 1024 ||
			!validDeviceName(deviceName) ||
			!validPlatforms.has(platform as DevicePlatform)
		) {
			reply(response, 400, { error: "请填写有效的账号、密码、设备名称与平台类型。" });
			return;
		}
		const now = this.#now();
		for (const [source, attempts] of this.#attempts) if (attempts.until <= now) this.#attempts.delete(source);
		const peer = request.headers["x-assistant-client-ip"] ?? request.socket.remoteAddress ?? "unknown";
		const address = typeof peer === "string" && peer.length <= 64 ? peer : "unknown";
		const key = this.#attempts.has(address) || this.#attempts.size < maxSources ? address : "overflow";
		const attempts = this.#attempts.get(key) ?? { failures: 0, until: now + retryWindow };
		if (attempts.failures >= maxFailures || this.#verifying) {
			const wait = attempts.failures >= maxFailures ? Math.ceil((attempts.until - now) / 1000) : 2;
			response.setHeader("Retry-After", wait);
			reply(response, 429, { error: "登录尝试过多，请稍后再试。" });
			return;
		}
		this.#verifying = true;
		const token = randomBytes(32).toString("base64url");
		try {
			const device = await this.#store.issueDeviceToken(
				{ username, password },
				{
					id: randomUUID(),
					digest: hashToken(token),
					deviceName,
					platform: platform as DevicePlatform,
					now: this.#now(),
				},
			);
			if (!device) {
				attempts.failures++;
				this.#attempts.set(key, attempts);
				reply(response, 401, { error: "账号或密码不正确。" });
				return;
			}
			this.#attempts.delete(key);
			reply(response, 201, {
				token,
				username: device.username,
				device: {
					id: device.id,
					deviceName: device.deviceName,
					platform: device.platform,
					createdAt: device.createdAt,
					lastSeenAt: device.lastSeenAt,
				},
			});
		} finally {
			this.#verifying = false;
		}
	}
}

function bearerDigest(header: string | undefined): string | undefined {
	if (!header) return undefined;
	const match = /^Bearer\s+([A-Za-z0-9_-]{43})$/i.exec(header.trim());
	return match ? hashToken(match[1]) : undefined;
}

function hashToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

function validDeviceName(value: string): boolean {
	return value.length >= 1 && value.length <= 64 && value.isWellFormed() && !/[\p{Cc}\p{Cs}]/u.test(value);
}

async function readJson(request: IncomingMessage, response: ServerResponse): Promise<unknown> {
	if (request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
		reply(response, 415, { error: "expected application/json" });
		return undefined;
	}
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const part of request.iterator({ destroyOnReturn: false })) {
		const chunk = part as Buffer;
		size += chunk.length;
		if (size > maxJsonBytes) {
			request.resume();
			reply(response, 413, { error: "请求体过大。" });
			return undefined;
		}
		chunks.push(chunk);
	}
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
	} catch {
		reply(response, 400, { error: "无效的 JSON 请求体。" });
		return undefined;
	}
}

function reply(response: ServerResponse, status: number, data: object): void {
	response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
	response.end(JSON.stringify(data));
}
