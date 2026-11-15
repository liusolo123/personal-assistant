// The loopback HTTP gateway: the approved shell, JSON state, the SSE stream and the message API.

import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { resolveRoute } from "./assistant/router.ts";
import { ScriptedAssistant } from "./assistant/script.ts";
import { createScheduler, systemClock } from "./clock.ts";
import { DEFAULT_DELAYS, type Delays, isLoopbackAddress } from "./config.ts";
import { EventHub } from "./events.ts";
import { openEventStream } from "./http/sse.ts";
import { serveStatic } from "./http/static.ts";
import { openDatabase, reasonOf } from "./state/database.ts";
import { Store } from "./state/store.ts";
import type { Attachment, Message } from "./state/types.ts";
import {
	decodeFilename,
	formatBytes,
	isAllowedMime,
	MAX_ATTACHMENT_BYTES,
	normalizeMime,
	storedExtension,
	UPLOADS_DIR,
} from "./uploads.ts";

const JSON_BODY_LIMIT = 64 * 1024;
const ATTACHMENT_PATH = /^\/api\/attachments\/([^/]+)$/;
const APPROVAL_PATH = /^\/api\/approvals\/([^/]+)$/;

export type GatewayOptions = {
	/** Directory that holds `state.db`; tests use a temporary directory. */
	dataDir: string;
	host?: string;
	port?: number;
	/** Scripted delays; tests set them to zero. */
	delays?: Partial<Delays>;
};

export type Gateway = {
	start(): Promise<{ url: string; port: number }>;
	close(): Promise<void>;
};

/** Opens the state database, seeds a new one and returns a gateway that is ready to listen. */
export function createGateway(options: GatewayOptions): Gateway {
	const host = options.host ?? "127.0.0.1";
	const port = options.port ?? 0;
	const delays: Delays = { ...DEFAULT_DELAYS, ...options.delays };
	const clock = systemClock;
	const scheduler = createScheduler();
	const database = openDatabase(options.dataDir);
	const store = new Store(database, clock);
	store.seed();
	const hub = new EventHub(clock);
	const assistant = new ScriptedAssistant({ store, events: hub, scheduler, delays });
	const server: Server = createServer((request, response) => {
		void handle(request, response).catch((error: unknown) => {
			console.error(`assistant gateway error: ${reasonOf(error)}`);
			if (response.headersSent) {
				response.end();
				return;
			}
			sendJson(response, 500, { error: { code: "internal_error", message: "服务器内部错误。" } });
		});
	});
	let closed = false;

	async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		const method = request.method ?? "GET";

		if (method === "GET" && url.pathname === "/api/state") {
			sendJson(response, 200, store.snapshot());
			return;
		}
		if (method === "GET" && url.pathname === "/api/events") {
			openEventStream(response, hub, store.snapshot());
			return;
		}
		if (url.pathname === "/api/threads") {
			if (method !== "POST") {
				sendJson(response, 405, { error: { code: "method_not_allowed", message: "只接受 POST。" } });
				return;
			}
			await postThread(request, response);
			return;
		}
		if (url.pathname === "/api/attachments") {
			if (method !== "POST") {
				sendJson(response, 405, { error: { code: "method_not_allowed", message: "只接受 POST。" } });
				return;
			}
			await postAttachment(request, response, url);
			return;
		}
		const attachmentPath = ATTACHMENT_PATH.exec(url.pathname);
		if (attachmentPath !== null && method === "GET") {
			await serveAttachmentFile(decodeURIComponent(attachmentPath[1] ?? ""), response);
			return;
		}
		const approvalPath = APPROVAL_PATH.exec(url.pathname);
		if (approvalPath !== null) {
			if (method !== "POST") {
				sendJson(response, 405, { error: { code: "method_not_allowed", message: "只接受 POST。" } });
				return;
			}
			await postApproval(request, response, decodeURIComponent(approvalPath[1] ?? ""));
			return;
		}
		if (url.pathname === "/api/messages") {
			if (method !== "POST") {
				sendJson(response, 405, { error: { code: "method_not_allowed", message: "只接受 POST。" } });
				return;
			}
			await postMessage(request, response);
			return;
		}
		if (url.pathname === "/api/dev/reset") {
			if (method !== "POST") {
				sendJson(response, 405, { error: { code: "method_not_allowed", message: "只接受 POST。" } });
				return;
			}
			if (!isLoopbackAddress(request.socket.remoteAddress)) {
				sendJson(response, 403, { error: { code: "forbidden", message: "重置只允许从本机发起。" } });
				return;
			}
			scheduler.cancelAll();
			rmSync(join(options.dataDir, UPLOADS_DIR), { recursive: true, force: true });
			store.reset();
			const state = store.snapshot();
			hub.publish({ type: "snapshot", state });
			sendJson(response, 200, state);
			return;
		}
		if (method === "GET" && (await serveStatic(url.pathname, response))) return;
		if (url.pathname.startsWith("/api/")) {
			sendJson(response, 404, { error: { code: "not_found", message: "接口不存在。" } });
			return;
		}
		response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
		response.end("Not found");
	}

	async function postMessage(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const body = await readJsonBody(request);
		if (!body.ok) {
			sendJson(response, body.status, { error: { code: body.code, message: body.message } });
			return;
		}
		const text = field(body.value, "text");
		if (typeof text !== "string") {
			sendJson(response, 400, {
				error: { code: "invalid_text", message: "消息正文必须是字符串。" },
			});
			return;
		}
		const trimmed = text.trim();
		if (trimmed.length === 0) {
			sendJson(response, 400, { error: { code: "empty_text", message: "消息不能为空。" } });
			return;
		}
		const requestedThread = field(body.value, "threadId");
		if (requestedThread !== undefined && typeof requestedThread !== "string") {
			sendJson(response, 400, {
				error: { code: "invalid_thread_id", message: "threadId 必须是字符串。" },
			});
			return;
		}
		const thread = requestedThread === undefined ? store.mainThread() : store.thread(requestedThread);
		if (thread === undefined) {
			sendJson(response, 404, { error: { code: "thread_not_found", message: "线程不存在。" } });
			return;
		}
		const route = resolveRoute(store, thread, trimmed);
		if (!route.ok) {
			sendJson(response, 400, { error: { code: route.code, message: route.message } });
			return;
		}
		const pointer = route.target.pointer;
		if (pointer !== undefined) {
			const message = store.appendMessage({
				threadId: pointer.threadId,
				role: "system",
				kind: "pointer",
				text: pointer.text,
			});
			hub.publish({ type: "message.created", message });
		}
		const message: Message = assistant.handleMessage({ threadId: route.target.threadId, text: route.target.text });
		sendJson(response, 201, { message });
	}

	async function postThread(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const body = await readJsonBody(request);
		if (!body.ok) {
			sendJson(response, body.status, { error: { code: body.code, message: body.message } });
			return;
		}
		const title = field(body.value, "title");
		if (typeof title !== "string") {
			sendJson(response, 400, { error: { code: "invalid_title", message: "标题必须是字符串。" } });
			return;
		}
		const trimmed = title.trim();
		if (trimmed.length === 0) {
			sendJson(response, 400, { error: { code: "empty_title", message: "标题不能为空。" } });
			return;
		}
		const thread = store.createThread({ kind: "side", title: trimmed, subtitle: "旁聊" });
		hub.publish({ type: "thread.created", thread });
		sendJson(response, 201, { thread });
	}

	async function postAttachment(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
		const mime = normalizeMime(headerValue(request, "content-type"));
		if (!isAllowedMime(mime)) {
			sendJson(response, 415, {
				error: { code: "unsupported_media_type", message: "只接受图片、PDF 或纯文本文件。" },
			});
			return;
		}
		const filename = decodeFilename(headerValue(request, "x-filename"));
		if (filename === undefined) {
			sendJson(response, 400, { error: { code: "invalid_filename", message: "上传需要有效的 x-filename 头。" } });
			return;
		}
		const requestedThread = url.searchParams.get("threadId");
		const thread = requestedThread === null ? store.mainThread() : store.thread(requestedThread);
		if (thread === undefined) {
			sendJson(response, 404, { error: { code: "thread_not_found", message: "线程不存在。" } });
			return;
		}
		const body = await readBinaryBody(request, MAX_ATTACHMENT_BYTES);
		if (!body.ok) {
			sendJson(response, body.status, { error: { code: body.code, message: body.message } });
			return;
		}
		if (body.data.length === 0) {
			sendJson(response, 400, { error: { code: "empty_file", message: "文件不能为空。" } });
			return;
		}

		const id = randomUUID();
		const stored = `${id}${storedExtension(mime, filename)}`;
		const uploads = join(options.dataDir, UPLOADS_DIR);
		const path = join(uploads, stored);
		await mkdir(uploads, { recursive: true });
		await writeFile(path, body.data);

		let message: Message;
		let attachment: Attachment;
		try {
			message = store.appendMessage({ threadId: thread.id, role: "user", kind: "attachment", text: "" });
			attachment = store.createAttachment({
				id,
				messageId: message.id,
				filename,
				mime,
				size: body.data.length,
				path: stored,
			});
		} catch (error) {
			await rm(path, { force: true });
			throw error;
		}

		hub.publish({ type: "message.created", message });
		hub.publish({ type: "attachment.created", attachment });
		assistant.handleAttachment({ threadId: thread.id, filename, size: body.data.length });
		sendJson(response, 201, { message, attachment });
	}

	async function postApproval(request: IncomingMessage, response: ServerResponse, id: string): Promise<void> {
		const body = await readJsonBody(request);
		if (!body.ok) {
			sendJson(response, body.status, { error: { code: body.code, message: body.message } });
			return;
		}
		const decision = field(body.value, "decision");
		if (decision !== "confirm" && decision !== "decline") {
			sendJson(response, 400, {
				error: { code: "invalid_decision", message: "decision 必须是 confirm 或 decline。" },
			});
			return;
		}
		const result = store.resolveApproval(id, decision);
		if (result.kind === "missing") {
			sendJson(response, 404, { error: { code: "approval_not_found", message: "确认不存在。" } });
			return;
		}
		if (result.kind === "already_resolved") {
			sendJson(response, 409, { error: { code: "approval_resolved", message: "这个确认已经处理过。" } });
			return;
		}
		hub.publish({ type: "approval.resolved", approval: result.approval });
		if (result.task !== undefined) hub.publish({ type: "task.updated", task: result.task });
		sendJson(response, 200, { approval: result.approval, task: result.task });
	}

	async function serveAttachmentFile(id: string, response: ServerResponse): Promise<void> {
		const record = store.attachment(id);
		if (record === undefined) {
			sendJson(response, 404, { error: { code: "attachment_not_found", message: "附件不存在。" } });
			return;
		}
		let data: Buffer;
		try {
			data = await readFile(join(options.dataDir, UPLOADS_DIR, record.path));
		} catch {
			sendJson(response, 404, { error: { code: "attachment_missing", message: "附件文件不存在。" } });
			return;
		}
		response.writeHead(200, {
			"content-type": record.attachment.mime,
			"content-length": String(data.length),
			"content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(record.attachment.filename)}`,
			"x-content-type-options": "nosniff",
			"content-security-policy": "default-src 'none'; sandbox",
			"cache-control": "no-store",
		});
		response.end(data);
	}

	return {
		async start(): Promise<{ url: string; port: number }> {
			await new Promise<void>((resolve, reject) => {
				const onError = (error: Error): void => reject(error);
				server.once("error", onError);
				server.listen(port, host, () => {
					server.off("error", onError);
					resolve();
				});
			});
			const address = server.address() as AddressInfo;
			const urlHost = host.includes(":") ? `[${host}]` : host;
			return { url: `http://${urlHost}:${address.port}`, port: address.port };
		},

		async close(): Promise<void> {
			if (closed) return;
			closed = true;
			scheduler.cancelAll();
			await new Promise<void>((resolve, reject) => {
				server.close((error) => {
					if (error) reject(error);
					else resolve();
				});
				server.closeAllConnections();
			});
			database.close();
		},
	};
}

type JsonResult = { ok: true; value: unknown } | { ok: false; status: number; code: string; message: string };

async function readJsonBody(request: IncomingMessage): Promise<JsonResult> {
	const chunks: Buffer[] = [];
	let size = 0;
	try {
		for await (const chunk of request) {
			const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			size += buffer.length;
			if (size > JSON_BODY_LIMIT) {
				return { ok: false, status: 413, code: "payload_too_large", message: "请求正文过大。" };
			}
			chunks.push(buffer);
		}
	} catch {
		return { ok: false, status: 400, code: "invalid_body", message: "无法读取请求正文。" };
	}
	if (size === 0) {
		return { ok: false, status: 400, code: "invalid_json", message: "请求正文必须是 JSON 对象。" };
	}
	let value: unknown;
	try {
		value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		return { ok: false, status: 400, code: "invalid_json", message: "请求正文不是合法 JSON。" };
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return { ok: false, status: 400, code: "invalid_json", message: "请求正文必须是 JSON 对象。" };
	}
	return { ok: true, value };
}

function field(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null) return undefined;
	return (value as Record<string, unknown>)[key];
}

/** Reads a single-value request header; duplicated headers are not meaningful for the upload fields. */
function headerValue(request: IncomingMessage, name: string): string | undefined {
	const value = request.headers[name];
	return Array.isArray(value) ? value[0] : value;
}

type BinaryResult = { ok: true; data: Buffer } | { ok: false; status: number; code: string; message: string };

async function readBinaryBody(request: IncomingMessage, limit: number): Promise<BinaryResult> {
	const chunks: Buffer[] = [];
	let size = 0;
	try {
		for await (const chunk of request) {
			const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			size += buffer.length;
			// Keep draining after the limit so the client gets a response instead of a reset connection.
			if (size <= limit) chunks.push(buffer);
		}
	} catch {
		return { ok: false, status: 400, code: "invalid_body", message: "无法读取上传内容。" };
	}
	if (size > limit) {
		return {
			ok: false,
			status: 413,
			code: "payload_too_large",
			message: `文件不能超过 ${formatBytes(limit)}。`,
		};
	}
	return { ok: true, data: Buffer.concat(chunks) };
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
	response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
	response.end(JSON.stringify(body));
}
