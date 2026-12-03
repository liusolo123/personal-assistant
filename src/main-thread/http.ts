// Exposes independent threads and their queues on a loopback listener.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { selectAttachments } from "./attachment-context.ts";
import { attachmentName, fileLimit, matchesFormat, mimeTypes } from "./attachment-formats.ts";
import type { GitHubError } from "./github-client.ts";
import {
	isActivity,
	isRunRule,
	validGoalName,
	validGoalText,
	validWorkoutNotes,
	validWorkoutTime,
} from "./goal-actions.ts";
import { validDay } from "./goal-calendar.ts";
import { resolveHistoryRequest } from "./history-request.ts";
import { MainThread, maxPageLimit } from "./main-thread.ts";
import type { MemoryStore } from "./memory-store.ts";
import { type EffectiveUserPolicy, validThinkingLevel } from "./model-policy.ts";
import { outputMimeTypes } from "./output-formats.ts";
import { parsePersonaInput } from "./persona-store.ts";
import { describeSchedule, parseSchedule } from "./proactive-schedule.ts";
import { maxActiveJobs, validJobBody, validJobTitle } from "./proactive-store.ts";
import { streamClientEvents, streamDirectory, streamMainThread } from "./sse.ts";
import { ThreadDirectory } from "./thread-directory.ts";
import { validTitle } from "./thread-tool.ts";
import { VoiceGateway } from "./voice-gateway.ts";
import type { VoiceRuntime } from "./voice-types.ts";
import { serveChat } from "./web.ts";
import type { WebAuth } from "./web-auth.ts";
import { rejectUpgrade } from "./ws-server.ts";

const maxBodyBytes = 128 * 1024;
let activeUploads = 0;

export async function listenMainThread(
	threads: MainThread | ThreadDirectory,
	address: number | string,
	auth?: WebAuth,
	options: { trustProxyAuth?: boolean; voice?: VoiceRuntime } = {},
) {
	const trustProxyAuth = options.trustProxyAuth === true;
	const voiceGateway =
		threads instanceof ThreadDirectory
			? new VoiceGateway(threads, options.voice, trustProxyAuth ? () => true : undefined)
			: undefined;
	const server = createServer((request, response) => {
		void route(threads, request, response, auth, trustProxyAuth, voiceGateway).catch((error: unknown) => {
			console.error("assistant: thread request failed", error);
			if (response.headersSent) response.destroy();
			else json(response, 500, { error: "会话暂时不可用。" });
		});
	});
	server.on("upgrade", (request, socket, head) => {
		const rawPath = (request.url ?? "").split("?", 1)[0];
		if (rawPath !== "/api/voice") {
			rejectUpgrade(socket, 404, { code: "not_found", error: "升级接口不存在。" });
			return;
		}
		if (auth && !trustProxyAuth) {
			rejectUpgrade(socket, 403, { code: "forbidden", error: "语音接口仅支持原生客户端令牌接入。" });
			return;
		}
		if (!voiceGateway) {
			rejectUpgrade(socket, 503, { code: "voice_disabled", error: "语音通话功能未启用。" });
			return;
		}
		void voiceGateway
			.handleUpgrade(request, socket, head)
			.catch(() => rejectUpgrade(socket, 503, { code: "voice_unavailable", error: "语音通话暂时不可用。" }));
	});
	server.once("close", () => {
		void voiceGateway?.close();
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
}

async function route(
	threads: MainThread | ThreadDirectory,
	request: IncomingMessage,
	response: ServerResponse,
	auth: WebAuth | undefined,
	trustProxyAuth: boolean,
	voiceGateway: VoiceGateway | undefined,
): Promise<void> {
	if (!auth && request.headers["x-assistant-form-auth"] === "required") {
		return json(response, 503, { error: "网页登录暂不可用。" });
	}
	const session = await auth?.authorize(request, response);
	if (session === false) return;
	const searchGrant = auth && session ? () => auth.isCurrent(session) : trustProxyAuth ? () => true : undefined;
	const url = request.url ?? "";
	const directory = threads instanceof ThreadDirectory ? threads : undefined;
	if (trustProxyAuth && directory && url.startsWith("/_internal/")) {
		if (request.method === "GET" && url === "/_internal/bootstrap-model") {
			const info = await directory.bootstrapModelInfo();
			return json(response, 200, { info: info ?? null });
		}
		if (request.method === "PUT" && url === "/_internal/model-policy") {
			const body = await readBody(request, response);
			if (body === undefined) return;
			if (!isEffectivePolicy(body)) return json(response, 400, { error: "invalid model policy" });
			await directory.applyModelPolicy(body);
			return json(response, 200, { ok: true, version: directory.models?.version ?? 0 });
		}
		return json(response, 404, { error: "not found" });
	}
	const attachmentRoute = /^\/api\/(?:main|threads\/([0-9a-f-]{36}))\/attachments\/([a-zA-Z0-9_-]{1,128})$/.exec(url);
	if (attachmentRoute) {
		const id = attachmentRoute[1] ?? "main";
		const thread = directory
			? await directory.thread(id)
			: id === "main" && threads instanceof MainThread
				? threads
				: undefined;
		if (!thread) return json(response, 404, { error: "会话不存在。" });
		return serveAttachment(
			thread,
			attachmentRoute[2],
			request,
			response,
			() => directory?.info(id)?.state === "archived",
		);
	}
	if (directory && /^\/api\/goals(?:[/?]|$)/.test(url)) {
		await manageGoals(directory, new URL(`http://localhost${url}`), request, response);
		return;
	}
	if (directory && /^\/api\/tasks(?:[/?]|$)/.test(url)) {
		await manageTasks(directory, new URL(`http://localhost${url}`), request, response);
		return;
	}
	if (directory && /^\/api\/notifications(?:[/?]|$)/.test(url)) {
		await manageNotifications(directory, new URL(`http://localhost${url}`), request, response);
		return;
	}
	if (directory && /^\/api\/persona(?:[/?]|$)/.test(url)) {
		await managePersona(directory, new URL(`http://localhost${url}`), request, response);
		return;
	}
	if (directory && /^\/api\/github(?:[/?]|$)/.test(url)) {
		await manageGitHub(directory, new URL(`http://localhost${url}`), request, response);
		return;
	}
	if (
		directory &&
		(url === "/api/memory" ||
			url === "/api/memory/reflection" ||
			url === "/api/memory/forget" ||
			url === "/api/memory/confirm" ||
			url === "/api/memory/undo")
	) {
		await manageMemory(() => directory.memory, url, request, response);
		return;
	}
	const parsedUrl = new URL(url, "http://localhost");
	const pathname = parsedUrl.pathname;
	const outputRoute = /^\/api\/(?:main|threads\/([0-9a-f-]{36}))\/outputs\/([a-zA-Z0-9_-]{1,128})$/.exec(pathname);
	if (outputRoute) {
		const id = outputRoute[1] ?? "main";
		const thread = directory
			? await directory.thread(id)
			: id === "main" && threads instanceof MainThread
				? threads
				: undefined;
		if (!thread) return json(response, 404, { error: "会话不存在。" });
		return serveOutput(
			thread,
			outputRoute[2],
			parsedUrl,
			request,
			response,
			() => directory?.info(id)?.state === "archived",
		);
	}
	const match =
		/^\/api\/(main|threads\/([0-9a-f-]{36}))(?:\/(events|messages|insert|stop|resend|rename|archive|restore|confirm|model))?$/.exec(
			pathname,
		);
	const action = match?.[3];
	const id = match?.[2] ?? "main";
	const getThread = () => (threads instanceof MainThread ? (id === "main" ? threads : undefined) : threads.thread(id));
	if (request.method === "GET") {
		if (url === "/api/session") {
			json(response, 200, { username: "assistant", isAdmin: false });
			return;
		}
		if (url === "/api/models") {
			json(response, 200, directory?.models?.publicState() ?? { defaultModelKey: null, models: [] });
			return;
		}
		if (url === "/api/voice/status") {
			json(response, 200, voiceGateway?.status() ?? { enabled: false, defaultVoice: null, voices: [] });
			return;
		}
		if (url === "/api/threads") {
			json(response, 200, directory?.list() ?? [{ id: "main", title: "主会话", state: "active" }]);
			return;
		}
		if (url === "/api/threads/events") {
			streamDirectory(directory, response, session && auth?.watch(session, response));
			return;
		}
		if (pathname === "/api/events") {
			const cursor = parseNotificationCursor(parsedUrl.searchParams, request.headers["last-event-id"]);
			if (cursor === "invalid") {
				json(response, 400, { error: "通知游标参数不正确。" });
				return;
			}
			streamClientEvents(directory, response, {
				afterNotificationSeq: cursor,
				authorized: session && auth?.watch(session, response),
			});
			return;
		}
		if (match && (action === undefined || (action === "events" && !parsedUrl.search))) {
			let snapshotOptions: { before?: number; limit?: number } | undefined;
			if (action === undefined && parsedUrl.search) {
				const parsed = parsePageQuery(parsedUrl.searchParams);
				if (!parsed) {
					json(response, 400, { error: "分页参数不正确。" });
					return;
				}
				snapshotOptions = parsed;
			}
			const thread = await getThread();
			if (!thread) json(response, 404, { error: "会话不存在。" });
			else if (action === "events") {
				if (directory && id === "main") await directory.ensurePersonaOnboarding();
				streamMainThread(thread, response, session && auth?.watch(session, response));
			} else {
				if (directory && id === "main" && !parsedUrl.search) await directory.ensurePersonaOnboarding();
				json(response, 200, thread.snapshot(snapshotOptions));
			}
			return;
		}
		if (serveChat(url, response)) return;
	}
	if (parsedUrl.search) {
		json(response, 404, { error: "not found" });
		return;
	}
	const create = directory && url === "/api/threads";
	const manage =
		directory &&
		id !== "main" &&
		(action === "rename" || action === "archive" || action === "restore" || action === "confirm");
	if (
		request.method !== "POST" ||
		!(
			create ||
			manage ||
			action === "messages" ||
			action === "insert" ||
			action === "stop" ||
			action === "resend" ||
			action === "model"
		)
	) {
		json(response, 404, { error: "not found" });
		return;
	}
	const body = await readBody(request, response);
	if (body === undefined) return;
	let title = "";
	if (create || (manage && action === "rename")) {
		if (
			!body ||
			typeof body !== "object" ||
			!("title" in body) ||
			typeof body.title !== "string" ||
			!validTitle(body.title.trim())
		) {
			json(response, 400, { error: "旁聊名称必须为 1 到 60 个字符。" });
			return;
		}
		title = body.title.trim();
		if (create) {
			json(response, 201, { id: directory.create(title) });
			return;
		}
	}
	if (manage) {
		if (action === "archive" && directory.isBusy(id)) {
			json(response, 409, { error: "还有正在回复或排队的消息，暂时不能归档。" });
			return;
		}
		const result = directory.change(id, action, title);
		if (result === "missing") json(response, 404, { error: "会话不存在。" });
		else if (result === "conflict") json(response, 409, { error: "没有待确认的旁聊建议。" });
		else json(response, 200, { id });
		return;
	}
	const thread = await getThread();
	if (!thread) {
		json(response, 404, { error: "会话不存在。" });
		return;
	}
	if (action === "model") {
		if (directory?.info(id)?.state === "archived") {
			json(response, 409, { error: "旁聊已归档，请先恢复。" });
			return;
		}
		if (
			!body ||
			typeof body !== "object" ||
			!("modelKey" in body) ||
			typeof body.modelKey !== "string" ||
			("thinkingLevel" in body && body.thinkingLevel !== undefined && !validThinkingLevel(body.thinkingLevel))
		) {
			json(response, 400, { error: "请选择有效的模型与思考强度。" });
			return;
		}
		const outcome = thread.setModelSelection(
			body.modelKey,
			"thinkingLevel" in body && validThinkingLevel(body.thinkingLevel) ? body.thinkingLevel : undefined,
		);
		if (outcome.kind === "unavailable") json(response, 503, { error: "模型策略暂时不可用。" });
		else if (outcome.kind === "invalid_model") json(response, 409, { error: "所选模型当前不可用。" });
		else if (outcome.kind === "invalid_thinking") json(response, 400, { error: "当前模型不支持该思考强度。" });
		else if (outcome.kind === "updated") json(response, 200, outcome.selection);
		return;
	}
	if (action === "stop") {
		if (!hasRequestId(body)) json(response, 400, { error: "expected the active requestId" });
		else if (thread.stop(body.requestId)) json(response, 202, { requestId: body.requestId, status: "stopping" });
		else json(response, 409, { error: "request is not the active reply" });
		return;
	}
	if (action === "resend") {
		if (
			!hasRequestId(body) ||
			!("sourceRequestId" in body) ||
			typeof body.sourceRequestId !== "string" ||
			!requestToken.test(body.sourceRequestId) ||
			("includeAttachments" in body && typeof body.includeAttachments !== "boolean")
		) {
			json(response, 400, { error: "expected requestId and sourceRequestId tokens" });
			return;
		}
		if (directory?.info(id)?.state === "archived") {
			json(response, 409, { error: "旁聊已归档，请先恢复。" });
			return;
		}
		const includeAttachments = "includeAttachments" in body ? (body.includeAttachments as boolean) : true;
		if (directory?.models) {
			const selection = thread.modelSelection();
			const effective = selection?.effectiveModelKey
				? directory.models.findModel(selection.effectiveModelKey)
				: undefined;
			if (!effective) {
				json(response, 409, { error: "当前暂无可用模型，请联系管理员配置后再试。" });
				return;
			}
			if (
				includeAttachments &&
				thread.attachments
					.forRequest(body.sourceRequestId)
					.some((file) => file.format === "png" || file.format === "jpeg" || file.format === "webp") &&
				!effective.supportsImages
			) {
				json(response, 409, { error: "当前模型不支持图片输入，请切换支持图片的模型或仅重发文字。" });
				return;
			}
		}
		const outcome = thread.resend(
			body.sourceRequestId,
			body.requestId,
			includeAttachments,
			() => ({ kind: "ordinary" }),
			searchGrant,
		);
		if (outcome.kind === "accepted") json(response, 202, outcome.receipt);
		else if (outcome.kind === "missing") json(response, 404, { error: "找不到要重新发送的原消息。" });
		else if (outcome.kind === "not_resendable")
			json(response, 409, { error: "只有失败或已中断的消息可以重新发送。" });
		else if (outcome.kind === "attachments_deleted") {
			json(response, 409, {
				code: "attachments_deleted",
				hasText: outcome.hasText,
				error: outcome.hasText
					? "原消息中有附件原件已删除，无法带附件重发，可仅重发文字。"
					: "原消息的附件原件已删除，无法重新发送。",
			});
		} else if (outcome.kind === "empty") json(response, 409, { error: "原消息没有可重新发送的文字内容。" });
		else json(response, 409, { error: outcome.message });
		return;
	}
	// Check the latest state after awaiting the worker, with no yield before acceptance.
	if (directory?.info(id)?.state === "archived") {
		json(response, 409, { error: "旁聊已归档，请先恢复。" });
		return;
	}
	if (action === "insert") {
		if (!hasRequestId(body)) {
			json(response, 400, { error: "expected a requestId token" });
			return;
		}
		if ("queuedRequestId" in body) {
			if (typeof body.queuedRequestId !== "string" || !requestToken.test(body.queuedRequestId)) {
				json(response, 400, { error: "expected a queuedRequestId token" });
			} else if (await thread.insertQueued(body.requestId, body.queuedRequestId)) {
				json(response, 202, { insertId: body.queuedRequestId });
			} else {
				json(response, 409, { error: "这条回复已结束或该排队消息已开始处理，无法插入。" });
			}
			return;
		}
		if (
			!("text" in body) ||
			typeof body.text !== "string" ||
			!body.text.isWellFormed() ||
			body.text.includes("\0") ||
			!body.text.trim() ||
			"attachmentDigest" in body ||
			!("insertId" in body) ||
			typeof body.insertId !== "string" ||
			!requestToken.test(body.insertId)
		) {
			json(response, 400, { error: "expected an insertId token" });
		} else if (await thread.insert({ requestId: body.requestId, insertId: body.insertId, text: body.text })) {
			json(response, 202, { insertId: body.insertId });
		} else {
			json(response, 409, { error: "这条回复已结束或不再接收插入。草稿未发送。" });
		}
		return;
	}
	if (
		!hasRequestId(body) ||
		!("text" in body) ||
		typeof body.text !== "string" ||
		!body.text.isWellFormed() ||
		body.text.includes("\0")
	) {
		json(response, 400, { error: "expected a requestId token and valid text" });
		return;
	}
	const digest = "attachmentDigest" in body ? body.attachmentDigest : undefined;
	if (
		(digest !== undefined && (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest))) ||
		(!digest && !body.text.trim())
	) {
		return json(response, 400, { error: "请输入消息或选择附件。" });
	}
	if (digest && !sameOrigin(request)) return json(response, 403, { error: "来源不允许。" });
	const receipt = thread.receipt(body.requestId);
	if (receipt) {
		json(response, 202, receipt);
		return;
	}
	if (directory?.models) {
		const selection = thread.modelSelection();
		const effective = selection?.effectiveModelKey
			? directory.models.findModel(selection.effectiveModelKey)
			: undefined;
		if (!effective) {
			json(response, 409, { error: "当前暂无可用模型，请联系管理员配置后再试。" });
			return;
		}
		if (digest && thread.attachments.hasStagedImages(body.requestId) && !effective.supportsImages) {
			json(response, 409, { error: "当前模型不支持图片输入，请切换支持图片的模型或移除图片。" });
			return;
		}
	}
	let attachmentLookup: ReturnType<typeof resolveHistoryRequest> | undefined;
	if (directory) {
		const candidate = resolveHistoryRequest(body.text, id, directory.list());
		if (candidate.kind === "lookup") {
			const source = await directory.thread(candidate.request.sourceId);
			if (
				source &&
				selectAttachments(candidate.request.question, source.attachments.inHistory(), "source").kind !== "none"
			) {
				attachmentLookup = candidate;
			}
		}
	}
	const accepted = thread.accept(
		body.requestId,
		body.text,
		attachmentLookup?.kind === "lookup" ? attachmentLookup.request : undefined,
		digest,
		searchGrant,
	);
	if (accepted) json(response, 202, accepted);
	else json(response, 409, { error: "附件尚未全部上传，或暂存已经过期。请重新上传后发送。" });
}

async function serveAttachment(
	thread: MainThread,
	id: string,
	request: IncomingMessage,
	response: ServerResponse,
	archived: () => boolean,
) {
	if (request.method === "GET") {
		const attachment = thread.attachments.info(id);
		const original = attachment && thread.attachments.open(id);
		if (!attachment || !original) return json(response, 404, { error: "附件不存在或原件已删除。" });
		let bytes: Uint8Array;
		try {
			bytes = original.read();
		} catch (error) {
			original.release();
			throw error;
		}
		const mime = mimeTypes[attachment.format];
		const encoded = encodeURIComponent(attachment.name).replace(
			/[!'()*]/g,
			(char) => `%${char.charCodeAt(0).toString(16)}`,
		);
		response.once("close", original.release);
		response.writeHead(200, {
			"Content-Type": mime,
			"Content-Disposition": `${mime.startsWith("image/") ? "inline" : "attachment"}; filename*=UTF-8''${encoded}`,
			"Content-Length": bytes.byteLength,
			"Cache-Control": "private, no-store",
			"X-Content-Type-Options": "nosniff",
			"Content-Security-Policy": "default-src 'none'; sandbox",
		});
		response.end(bytes);
		return;
	}
	if (!sameOrigin(request)) return json(response, 403, { error: "来源不允许。" });
	const draft = request.headers["x-upload-request"];
	if (draft !== undefined && (typeof draft !== "string" || !requestToken.test(draft)))
		return json(response, 400, { error: "无效的附件草稿。" });
	if (request.method === "DELETE") {
		const removed = thread.removeAttachment(id, draft);
		if (removed === "busy") return json(response, 409, { error: "附件正在读取，请稍后再删除。" });
		if (removed === "missing") return json(response, 404, { error: "找不到附件。" });
		return json(response, 200, { id });
	}
	if (request.method !== "PUT" || !draft) return json(response, 405, { error: "不支持此附件操作。" });
	if (archived()) return json(response, 409, { error: "旁聊已归档，请先恢复。" });
	if (request.headers["content-type"] !== "application/octet-stream")
		return json(response, 415, { error: "附件须以原始文件上传。" });
	const header = request.headers["x-filename"];
	const file = attachmentName(typeof header === "string" ? header : undefined);
	if (!file) return json(response, 415, { error: "不支持此文件类型或文件名。" });
	const limit = fileLimit(file.format);
	if (Number(request.headers["content-length"]) > limit)
		return json(response, 413, { error: "附件超过单文件大小上限。" });
	if (activeUploads >= 4) return json(response, 429, { error: "上传较多，请稍后重试。" });
	activeUploads++;
	try {
		const chunks: Buffer[] = [];
		let size = 0;
		for await (const part of request.iterator({ destroyOnReturn: false })) {
			// The HTTP stream has no text encoding.
			const chunk = part as Buffer;
			size += chunk.length;
			if (size > limit) {
				request.resume();
				return json(response, 413, { error: "附件超过单文件大小上限。" });
			}
			chunks.push(chunk);
		}
		const bytes = Buffer.concat(chunks, size);
		if (!matchesFormat(file.format, bytes)) return json(response, 415, { error: "附件为空，或内容与所选类型不符。" });
		if (archived()) return json(response, 409, { error: "旁聊已归档，请先恢复。" });
		const result = thread.attachments.stage({ id, requestId: draft, ...file, bytes });
		if (result === "limit") return json(response, 413, { error: "每条消息的附件总量不能超过 50 MB。" });
		if (result === "conflict") return json(response, 409, { error: "附件草稿冲突，请刷新状态后重试。" });
		return json(response, 201, { id, ...file, size });
	} finally {
		activeUploads--;
	}
}

async function serveOutput(
	thread: MainThread,
	id: string,
	parsedUrl: URL,
	request: IncomingMessage,
	response: ServerResponse,
	archived: () => boolean,
) {
	if (request.method === "GET") {
		const preview = parsedUrl.searchParams.get("preview");
		if (parsedUrl.search && (preview !== "1" || parsedUrl.searchParams.size > 1)) {
			return json(response, 400, { error: "参数不正确。" });
		}
		const output = thread.outputs.info(id);
		if (!output || output.deleted) return json(response, 404, { error: "产出文件不存在或原件已删除。" });
		if (preview === "1" && output.format !== "html") {
			return json(response, 400, { error: "仅支持预览 HTML 产出文件。" });
		}
		const original = thread.outputs.open(id);
		if (!original) return json(response, 404, { error: "产出文件不存在或原件已删除。" });
		let bytes: Uint8Array;
		try {
			bytes = original.read();
		} catch (error) {
			original.release();
			throw error;
		}
		const encoded = encodeURIComponent(output.name).replace(
			/[!'()*]/g,
			(char) => `%${char.charCodeAt(0).toString(16)}`,
		);
		response.once("close", original.release);
		response.writeHead(200, {
			"Content-Type": outputMimeTypes[output.format],
			"Content-Disposition": `${preview === "1" ? "inline" : "attachment"}; filename*=UTF-8''${encoded}`,
			"Content-Length": bytes.byteLength,
			"Cache-Control": "private, no-store",
			"X-Content-Type-Options": "nosniff",
			"Content-Security-Policy":
				preview === "1"
					? "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:"
					: "default-src 'none'; sandbox",
		});
		response.end(bytes);
		return;
	}
	if (parsedUrl.search) return json(response, 404, { error: "not found" });
	if (request.method !== "DELETE") return json(response, 405, { error: "不支持此产出文件操作。" });
	if (!sameOrigin(request)) return json(response, 403, { error: "来源不允许。" });
	if (archived()) return json(response, 409, { error: "旁聊已归档，请先恢复。" });
	const removed = thread.removeOutput(id);
	if (removed === "busy") return json(response, 409, { error: "产出文件正在下载或预览，请稍后再删除。" });
	if (removed === "missing") return json(response, 404, { error: "找不到产出文件。" });
	return json(response, 200, { id });
}

function sameOrigin(request: IncomingMessage): boolean {
	const origin = request.headers.origin;
	if (request.headers["sec-fetch-site"] === "cross-site") return false;
	if (!origin) return true;
	try {
		return new URL(origin).host === request.headers.host;
	} catch {
		return false;
	}
}

async function manageGoals(directory: ThreadDirectory, url: URL, request: IncomingMessage, response: ServerResponse) {
	const path = url.pathname;
	if (request.method === "GET" && path === "/api/goals") {
		const store = directory.goals;
		if (!store) return json(response, 503, { error: "目标暂时不可用。" });
		const day = url.searchParams.get("week");
		if (day !== null && !validDay(day)) return json(response, 400, { error: "周日期格式不正确。" });
		return json(response, 200, store.snapshot(day ?? undefined));
	}
	if (request.method === "GET" && path === "/api/goals/proposals") {
		const store = directory.goals;
		if (!store) return json(response, 503, { error: "目标暂时不可用。" });
		const threadId = url.searchParams.get("thread");
		if (!threadId || !directory.info(threadId)) return json(response, 404, { error: "会话不存在。" });
		return json(response, 200, store.proposals(threadId));
	}
	if (request.method !== "POST") return json(response, 404, { error: "目标操作不存在。" });
	const body = await readBody(request, response);
	if (body === undefined) return;
	const store = directory.goals;
	if (!store) return json(response, 503, { error: "目标暂时不可用。" });
	if (!body || typeof body !== "object") return json(response, 400, { error: "缺少目标操作数据。" });
	if (path === "/api/goals") {
		const title = "title" in body && typeof body.title === "string" ? body.title.trim() : "";
		const area = "area" in body ? (typeof body.area === "string" ? body.area.trim() : "") : null;
		if (!validGoalName(title) || (area !== null && !validGoalName(area))) {
			return json(response, 400, { error: "目标名称和选填领域须为 1 到 60 个字符。" });
		}
		return json(response, 200, store.createGoal(title, area).goal);
	}
	if (path === "/api/goals/trackers") {
		const name = "name" in body && typeof body.name === "string" ? body.name.trim() : "";
		if (!validGoalName(name) || !("rule" in body) || !isRunRule(body.rule)) {
			return json(response, 400, { error: "请填写追踪项名称并选择统计口径。" });
		}
		if (store.addTracker(name, body.rule) === "exists") return json(response, 409, { error: "已存在同名追踪项。" });
		return json(response, 201, { name });
	}
	const goal = /^\/api\/goals\/([0-9a-f-]{36})\/(state|references|edit)$/.exec(path);
	if (goal) {
		const [, id, operation] = goal;
		if (operation === "edit") {
			const title = "title" in body && typeof body.title === "string" ? body.title.trim() : "";
			const area =
				"area" in body && body.area !== null ? (typeof body.area === "string" ? body.area.trim() : "") : null;
			if (!validGoalName(title) || (area !== null && !validGoalName(area))) {
				return json(response, 400, { error: "目标名称和选填领域须为 1 到 60 个字符。" });
			}
			const result = store.editGoal(id, title, area);
			if (result === "missing") return json(response, 404, { error: "目标不存在。" });
			if (result === "conflict") return json(response, 409, { error: "已有同名进行中的目标。" });
			return json(response, 200, { id, title, area, changed: result === "saved" });
		}
		if (operation === "state") {
			if (!("state" in body) || (body.state !== "active" && body.state !== "ended")) {
				return json(response, 400, { error: "请指定结束或恢复。" });
			}
			const result = store.setGoalState(id, body.state);
			if (result === "missing") return json(response, 404, { error: "目标不存在。" });
			if (result === "conflict") return json(response, 409, { error: "已有同名进行中的目标。" });
			return json(response, 200, { id, state: body.state });
		}
		if (
			!("kind" in body) ||
			(body.kind !== "tracker" && body.kind !== "record") ||
			!("id" in body) ||
			typeof body.id !== "string" ||
			!("action" in body) ||
			(body.action !== "link" && body.action !== "unlink")
		) {
			return json(response, 400, { error: "请指定关联对象和操作。" });
		}
		const result = store.setReference(id, { kind: body.kind, id: body.id }, body.action);
		if (result === "missing_goal") return json(response, 404, { error: "目标不存在。" });
		if (result === "missing_target") return json(response, 404, { error: "关联对象不存在。" });
		return json(response, 200, { id, changed: result === "saved" });
	}
	const material = /^\/api\/goals\/([0-9a-f-]{36})\/materials$/.exec(path);
	if (material) {
		const text = "text" in body && typeof body.text === "string" ? body.text.trim() : "";
		if (!validGoalText(text)) return json(response, 400, { error: "资料须为 1 到 4000 个字符。" });
		if (store.saveMaterial(material[1], text) === "missing") return json(response, 404, { error: "目标不存在。" });
		return json(response, 200, { id: material[1] });
	}
	const materialDelete = /^\/api\/goals\/([0-9a-f-]{36})\/materials\/delete$/.exec(path);
	if (materialDelete) {
		if (!("id" in body) || typeof body.id !== "number" || !Number.isSafeInteger(body.id) || body.id < 1) {
			return json(response, 400, { error: "缺少有效的资料编号。" });
		}
		const result = store.deleteMaterial(materialDelete[1], body.id);
		if (result === "missing_goal") return json(response, 404, { error: "目标不存在。" });
		if (result === "missing_material") return json(response, 404, { error: "参考资料不存在。" });
		return json(response, 200, { id: materialDelete[1], deleted: body.id });
	}
	const tracker = /^\/api\/goals\/trackers\/([0-9a-f-]{36})\/(rule|state)$/.exec(path);
	if (tracker) {
		const [, id, action] = tracker;
		if (!store.tracker(id)) return json(response, 404, { error: "追踪项不存在。" });
		if (action === "rule") {
			if (
				!("rule" in body) ||
				!isRunRule(body.rule) ||
				!("revision" in body) ||
				typeof body.revision !== "number" ||
				!Number.isSafeInteger(body.revision)
			) {
				return json(response, 400, { error: "缺少有效的统计口径或规则版本。" });
			}
			if (!store.editTracker(id, body.rule, body.revision)) {
				return json(response, 409, { error: "规则已变更，请刷新后再修改。" });
			}
		} else {
			if (!("state" in body) || (body.state !== "paused" && body.state !== "active")) {
				return json(response, 400, { error: "请指定暂停或恢复。" });
			}
			store.setTrackerState(id, body.state);
		}
		return json(response, 200, { id });
	}
	const proposal = /^\/api\/goals\/proposals\/([0-9a-f-]{36})$/.exec(path);
	if (proposal) {
		if (!("decision" in body) || (body.decision !== "accept" && body.decision !== "decline")) {
			return json(response, 400, { error: "请选择是或否。" });
		}
		const state = directory.decideGoalProposal(proposal[1], body.decision);
		if (state === "missing") return json(response, 404, { error: "建议不存在。" });
		if (state === undefined) return json(response, 503, { error: "目标暂时不可用。" });
		return json(response, 200, { state });
	}
	const workout = /^\/api\/goals\/workouts\/([0-9a-f-]{36})\/(edit|delete)$/.exec(path);
	if (workout) {
		const [, id, op] = workout;
		if (op === "delete") {
			if (store.deleteWorkout(id) === "missing") return json(response, 404, { error: "训练记录不存在。" });
			return json(response, 200, { id, deleted: true });
		}
		const current = store.workout(id);
		if (!current) return json(response, 404, { error: "训练记录不存在。" });
		const day = "day" in body && typeof body.day === "string" ? body.day.trim() : "";
		const rawTime = "time" in body ? body.time : null;
		const time = rawTime === null || rawTime === "" ? null : typeof rawTime === "string" ? rawTime.trim() : undefined;
		const notes = "notes" in body && typeof body.notes === "string" ? body.notes.trim() : "";
		if (
			!validDay(day) ||
			day > store.today ||
			time === undefined ||
			(time !== null && !validWorkoutTime(time)) ||
			!("activity" in body) ||
			!isActivity(body.activity) ||
			!validWorkoutNotes(notes) ||
			!("revision" in body) ||
			typeof body.revision !== "number" ||
			!Number.isSafeInteger(body.revision)
		) {
			return json(response, 400, { error: "请填写有效的日期（不晚于今天）、时间、类型和备注。" });
		}
		if (current.revision !== body.revision) return json(response, 409, { error: "训练记录已变更，请刷新后再修改。" });
		const outcome = store.correctWorkout(current, { day, time, activity: body.activity, notes });
		if (outcome.status === "conflict") return json(response, 409, { error: "训练记录已变更，请刷新后再修改。" });
		if (outcome.status === "duplicate") return json(response, 409, { error: "同一天同一时间已有相同训练记录。" });
		if (outcome.status === "ambiguous")
			return json(response, 409, { error: "同一天已有未注明时间的同类训练，请补充开始时间以区分。" });
		return json(response, 200, outcome.record);
	}
	json(response, 404, { error: "目标操作不存在。" });
}

async function manageTasks(directory: ThreadDirectory, url: URL, request: IncomingMessage, response: ServerResponse) {
	const store = directory.proactive;
	const runner = directory.proactiveRunner;
	if (!store || !runner) return json(response, 503, { error: "定时任务暂时不可用。" });
	const path = url.pathname;
	if (request.method === "GET" && path === "/api/tasks") {
		const jobs = store.listJobs().map((job) => ({
			...job,
			scheduleText: describeSchedule(job.schedule),
			running: runner.isRunning(job.id),
		}));
		return json(response, 200, { timeZone: store.timeZone, activeLimit: maxActiveJobs, jobs });
	}
	const runsMatch = /^\/api\/tasks\/([0-9a-f-]{36})\/runs$/.exec(path);
	if (request.method === "GET" && runsMatch) {
		if (!store.getJob(runsMatch[1])) return json(response, 404, { error: "定时任务不存在。" });
		return json(response, 200, { runs: store.listRuns(runsMatch[1]) });
	}
	const runNowMatch = /^\/api\/tasks\/([0-9a-f-]{36})\/run$/.exec(path);
	if (request.method === "POST" && runNowMatch) {
		const outcome = runner.runNow(runNowMatch[1]);
		if (outcome.kind === "started") return json(response, 202, { runId: outcome.runId });
		if (outcome.kind === "missing") return json(response, 404, { error: "定时任务不存在。" });
		return json(response, 409, { error: "该任务正在运行中，请稍候再试。" });
	}
	const itemMatch = /^\/api\/tasks\/([0-9a-f-]{36})$/.exec(path);
	if (itemMatch && request.method === "DELETE") {
		if (!store.deleteJob(itemMatch[1])) return json(response, 404, { error: "定时任务不存在。" });
		return json(response, 200, { id: itemMatch[1], deleted: true });
	}
	if (itemMatch && request.method === "PATCH") {
		const body = await readBody(request, response);
		if (body === undefined) return;
		if (!body || typeof body !== "object") return json(response, 400, { error: "缺少任务更新数据。" });
		const existing = store.getJob(itemMatch[1]);
		if (!existing) return json(response, 404, { error: "定时任务不存在。" });
		const title = "title" in body ? (typeof body.title === "string" ? body.title.trim() : null) : undefined;
		if (title === null || (title !== undefined && !validJobTitle(title))) {
			return json(response, 400, { error: "任务名称须为 1 到 60 个字符。" });
		}
		const schedule = "schedule" in body ? parseSchedule(body.schedule, store.timeZone) : undefined;
		if ("schedule" in body && !schedule) {
			return json(response, 400, { error: "周期规则格式不正确。" });
		}
		const status =
			"status" in body ? (body.status === "active" || body.status === "paused" ? body.status : null) : undefined;
		if (status === null) return json(response, 400, { error: "任务状态仅支持 active 或 paused。" });
		const prompt = "prompt" in body ? (typeof body.prompt === "string" ? body.prompt.trim() : null) : undefined;
		if (
			existing.mode === "agent_run" &&
			(prompt === null || (prompt !== undefined && !validJobBody(prompt, "agent_run")))
		) {
			return json(response, 400, { error: "后台任务说明须为 1 到 4000 个字符。" });
		}
		const reminderText =
			"reminderText" in body ? (typeof body.reminderText === "string" ? body.reminderText.trim() : null) : undefined;
		if (
			existing.mode === "direct_reminder" &&
			(reminderText === null || (reminderText !== undefined && !validJobBody(reminderText, "direct_reminder")))
		) {
			return json(response, 400, { error: "提醒文案须为 1 到 2000 个字符。" });
		}
		const outcome = store.updateJob(itemMatch[1], {
			title,
			schedule,
			status: status ?? (existing.status === "completed" && schedule ? "active" : undefined),
			prompt: prompt ?? undefined,
			reminderText: reminderText ?? undefined,
		});
		if (outcome.kind === "updated") {
			return json(response, 200, {
				...outcome.job,
				scheduleText: describeSchedule(outcome.job.schedule),
				running: runner.isRunning(outcome.job.id),
			});
		}
		if (outcome.kind === "missing") return json(response, 404, { error: "定时任务不存在。" });
		if (outcome.kind === "limit")
			return json(response, 409, { error: `启用中的定时任务已达上限（${maxActiveJobs} 个）。` });
		if (outcome.kind === "completed") return json(response, 409, { error: "一次性任务已完成，请先更新触发时间。" });
		return json(response, 400, { error: "一次性任务的触发时间必须晚于当前时间。" });
	}
	json(response, 404, { error: "定时任务操作不存在。" });
}

async function manageNotifications(
	directory: ThreadDirectory,
	url: URL,
	request: IncomingMessage,
	response: ServerResponse,
) {
	const store = directory.proactive;
	if (!store) return json(response, 503, { error: "通知服务暂时不可用。" });
	if (request.method === "GET" && url.pathname === "/api/notifications") {
		return json(response, 200, store.notificationSummary());
	}
	if (request.method === "POST" && url.pathname === "/api/notifications/read") {
		const body = await readBody(request, response);
		if (body === undefined) return;
		if (!body || typeof body !== "object") return json(response, 400, { error: "缺少已读参数。" });
		const threadId = "threadId" in body && typeof body.threadId === "string" ? body.threadId.trim() : undefined;
		const ids =
			"ids" in body && Array.isArray(body.ids) && body.ids.every((id) => typeof id === "string")
				? (body.ids as string[])
				: undefined;
		if (!threadId && !ids?.length) return json(response, 400, { error: "请指定会话或通知编号。" });
		store.markNotificationsRead({ threadId, ids });
		return json(response, 200, store.notificationSummary());
	}
	json(response, 404, { error: "通知操作不存在。" });
}

async function managePersona(
	directory: ThreadDirectory,
	url: URL,
	request: IncomingMessage,
	response: ServerResponse,
): Promise<void> {
	const store = directory.persona;
	if (!store) return json(response, 503, { error: "角色设定暂时不可用。" });
	if (url.pathname === "/api/persona") {
		if (request.method === "GET") {
			json(response, 200, store.snapshot());
			return;
		}
		if (request.method !== "PUT") {
			json(response, 405, { error: "不支持此操作。" });
			return;
		}
		const body = await readBody(request, response);
		if (body === undefined) return;
		const parsed = parsePersonaInput(body);
		if (!parsed.ok) return json(response, 400, { error: "角色设定格式不正确。", fields: parsed.fields });
		const outcome = store.save(parsed.fields, parsed.version);
		if (outcome.kind === "conflict") {
			json(response, 409, {
				kind: "conflict",
				error: "角色设定已在其他端更新，请刷新后重试。",
				latest: outcome.snapshot,
			});
			return;
		}
		json(response, 200, outcome.snapshot);
		return;
	}
	const draftRoute = /^\/api\/persona\/drafts\/([0-9a-f-]{36})\/(confirm|cancel)$/.exec(url.pathname);
	if (!draftRoute) return json(response, 404, { error: "角色设定操作不存在。" });
	if (request.method !== "POST") return json(response, 405, { error: "不支持此操作。" });
	const outcome = draftRoute[2] === "confirm" ? store.confirmDraft(draftRoute[1]) : store.cancelDraft(draftRoute[1]);
	if (outcome.kind === "confirmed" || outcome.kind === "cancelled") {
		json(response, 200, outcome.snapshot);
		return;
	}
	if (outcome.kind === "missing") {
		json(response, 404, { kind: "missing", error: "这份角色设定草案不存在。", latest: outcome.snapshot });
		return;
	}
	json(response, 409, {
		kind: outcome.kind,
		error:
			outcome.kind === "locked"
				? "角色设定已经确认并锁定，不能再确认草案。"
				: "这份角色设定草案已失效，不能再确认。",
		latest: outcome.snapshot,
	});
}

async function manageGitHub(
	directory: ThreadDirectory,
	url: URL,
	request: IncomingMessage,
	response: ServerResponse,
): Promise<void> {
	const github = directory.github;
	if (!github) return json(response, 503, { error: "GitHub 代码仓暂时不可用。" });
	if (url.pathname === "/api/github") {
		if (request.method === "GET") {
			json(response, 200, github.status());
			return;
		}
		if (request.method === "DELETE") {
			json(response, 200, github.clear());
			return;
		}
		if (request.method !== "PUT") {
			json(response, 405, { error: "不支持此 GitHub 凭据操作。" });
			return;
		}
		const body = await readBody(request, response);
		if (body === undefined) return;
		if (
			!body ||
			typeof body !== "object" ||
			Array.isArray(body) ||
			!("token" in body) ||
			typeof body.token !== "string"
		) {
			json(response, 400, { error: "请填写 GitHub 访问令牌。" });
			return;
		}
		const outcome = await github.save(body.token);
		if (!outcome.ok) {
			json(response, githubErrorStatus(outcome.error), {
				code: outcome.error.code,
				error: outcome.error.message,
			});
			return;
		}
		json(response, 200, {
			configured: outcome.status.configured,
			updatedAt: outcome.status.updatedAt,
			tokenExpiresAt: outcome.tokenExpiresAt,
			repositories: outcome.repositories,
		});
		return;
	}
	if (url.pathname === "/api/github/test") {
		if (request.method !== "POST") {
			json(response, 405, { error: "不支持此 GitHub 连接测试操作。" });
			return;
		}
		const outcome = await github.test();
		if (outcome.ok) {
			json(response, 200, {
				ok: true,
				checkedAt: outcome.checkedAt,
				tokenExpiresAt: outcome.tokenExpiresAt,
				repositories: outcome.repositories,
				error: null,
			});
			return;
		}
		json(response, githubErrorStatus(outcome.error), {
			ok: false,
			checkedAt: outcome.checkedAt,
			tokenExpiresAt: null,
			repositories: [],
			error: { code: outcome.error.code, message: outcome.error.message },
		});
		return;
	}
	json(response, 404, { error: "GitHub 操作不存在。" });
}

function githubErrorStatus(error: GitHubError): number {
	if (error.code === "invalid_request") return 400;
	if (error.code === "invalid_token") return 401;
	if (error.code === "not_configured") return 409;
	return 502;
}

async function manageMemory(
	getStore: () => MemoryStore | undefined,
	url: string,
	request: IncomingMessage,
	response: ServerResponse,
): Promise<void> {
	if (request.method === "GET" && url === "/api/memory") {
		const store = getStore();
		if (store) json(response, 200, store.snapshot());
		else json(response, 503, { error: "长期记忆暂时不可用。" });
		return;
	}
	if (request.method === "PUT" && url === "/api/memory/reflection") {
		const store = getStore();
		if (!store) {
			json(response, 503, { error: "长期记忆暂时不可用。" });
			return;
		}
		const body = await readBody(request, response);
		if (body === undefined) return;
		if (!body || typeof body !== "object" || !("enabled" in body) || typeof body.enabled !== "boolean") {
			json(response, 400, { error: "夜间复盘开关必须是布尔值。" });
			return;
		}
		json(response, 200, store.setReflectionEnabled(body.enabled));
		return;
	}
	if (url === "/api/memory/reflection") {
		json(response, 405, { error: "不支持此操作。" });
		return;
	}
	if (request.method !== "POST") {
		json(response, 405, { error: "不支持此操作。" });
		return;
	}
	const body = await readBody(request, response);
	if (body === undefined) return;
	const store = getStore();
	if (!store) {
		json(response, 503, { error: "长期记忆暂时不可用。" });
		return;
	}
	if (!body || typeof body !== "object" || !("version" in body) || typeof body.version !== "string") {
		json(response, 400, { error: "缺少记忆版本。" });
		return;
	}
	let outcome: ReturnType<MemoryStore["save"]>;
	if (url === "/api/memory/forget") {
		if (!("id" in body) || typeof body.id !== "string") {
			json(response, 400, { error: "缺少要忘记的条目。" });
			return;
		}
		outcome = store.forget(body.version, body.id, null);
	} else if (url === "/api/memory/confirm") {
		if (!("id" in body) || typeof body.id !== "string") {
			json(response, 400, { error: "缺少要确认的条目。" });
			return;
		}
		outcome = store.confirm(body.version, body.id);
	} else if (url === "/api/memory/undo") {
		if (
			!("revision" in body) ||
			typeof body.revision !== "number" ||
			!Number.isSafeInteger(body.revision) ||
			body.revision < 1
		) {
			json(response, 400, { error: "缺少有效的变更编号。" });
			return;
		}
		outcome = store.undo(body.version, body.revision);
	} else {
		if (
			!("markdown" in body) ||
			typeof body.markdown !== "string" ||
			!body.markdown.isWellFormed() ||
			body.markdown.includes("\0")
		) {
			json(response, 400, { error: "记忆草稿格式不正确。" });
			return;
		}
		outcome = store.save(body.version, body.markdown);
	}
	if (outcome.kind === "conflict" || outcome.kind === "unavailable") {
		json(response, 409, { kind: outcome.kind, latest: store.snapshot() });
	} else if (outcome.kind === "credential") {
		json(response, 422, { error: "密码、密钥、验证码等凭据不会写入长期记忆。" });
	} else if (outcome.kind === "unsectioned") {
		json(response, 422, {
			kind: "unsectioned",
			error: "每条记忆都要放在「## 用户陈述」或「## 推测」之下，两个标题都要保留。草稿未保存。",
		});
	} else if (outcome.kind === "invalid") {
		json(response, 422, { error: "修改这条会影响相邻条目。请先在编辑区用空行分开，再重试。" });
	} else {
		json(response, 200, store.snapshot());
	}
}

async function readBody(request: IncomingMessage, response: ServerResponse): Promise<unknown> {
	if (request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
		json(response, 415, { error: "expected application/json" });
		return;
	}
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const part of request.iterator({ destroyOnReturn: false })) {
		// The HTTP stream uses Buffers because no text encoding has been installed.
		const chunk = part as Buffer;
		size += chunk.length;
		if (size > maxBodyBytes) {
			request.resume();
			json(response, 413, { error: "message body is too large" });
			return;
		}
		chunks.push(chunk);
	}
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
	} catch {
		json(response, 400, { error: "invalid JSON body" });
		return;
	}
}

const requestToken = /^[a-zA-Z0-9_-]{1,128}$/;

function hasRequestId(value: unknown): value is { requestId: string } {
	return (
		typeof value === "object" &&
		value !== null &&
		"requestId" in value &&
		typeof value.requestId === "string" &&
		requestToken.test(value.requestId)
	);
}

function json(response: ServerResponse, status: number, data: object): void {
	response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
	response.end(JSON.stringify(data));
}

function parseNotificationCursor(
	params: URLSearchParams,
	lastEventId: string | string[] | undefined,
): number | undefined | "invalid" {
	for (const key of params.keys()) {
		if (key !== "afterNotificationSeq") return "invalid";
	}
	const raw = params.get("afterNotificationSeq") ?? (typeof lastEventId === "string" ? lastEventId.trim() : undefined);
	if (raw === undefined || raw === "") return undefined;
	if (!/^(?:0|[1-9]\d*)$/.test(raw)) return "invalid";
	const value = Number(raw);
	return Number.isSafeInteger(value) ? value : "invalid";
}

function parsePageQuery(params: URLSearchParams): { before?: number; limit?: number } | undefined {
	for (const key of params.keys()) {
		if (key !== "before" && key !== "limit") return;
	}
	const parsePositive = (name: string) => {
		const raw = params.get(name);
		if (raw === null) return undefined;
		if (!/^[1-9]\d*$/.test(raw)) return null;
		const value = Number(raw);
		return Number.isSafeInteger(value) ? value : null;
	};
	const before = parsePositive("before");
	const limit = parsePositive("limit");
	if (before === null || limit === null || (limit !== undefined && limit > maxPageLimit)) return;
	return { before, limit };
}

function isEffectivePolicy(value: unknown): value is EffectiveUserPolicy {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Partial<EffectiveUserPolicy>;
	return (
		typeof candidate.version === "number" &&
		typeof candidate.configured === "boolean" &&
		(candidate.defaultModelKey === null || typeof candidate.defaultModelKey === "string") &&
		Array.isArray(candidate.providers) &&
		Array.isArray(candidate.models)
	);
}
