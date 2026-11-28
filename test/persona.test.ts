// Verifies persona storage, validation, all request paths, SSE updates, and history/memory isolation (ADR 0040).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { listenMainThread } from "../src/main-thread/http.ts";
import { ThreadDirectory } from "../src/main-thread/thread-directory.ts";
import { defaultVolcengineVoice } from "../src/main-thread/voice-providers.ts";
import type { VoiceRuntime } from "../src/main-thread/voice-types.ts";

type ModelCall = { system: string; userTexts: string[] };
type Snapshot = {
	userAddress: string;
	assistantName: string;
	stylePresets: string[];
	styleNotes: string;
	basePersona: string;
	initialized: boolean;
	version: number;
	updatedAt: number | null;
	presets: { id: string; label: string }[];
	limits: Record<string, number>;
	defaultAssistantName: string;
};
type Request = { requestId: string; status: string; replies: { text: string }[] };

const marker = "PERSONA-MARKER-4c19";
const personaText = {
	userAddress: "阿岚",
	assistantName: "小助",
	stylePresets: ["warm", "concise", "warm"],
	styleNotes: "回答时先给结论，再补充必要细节。",
	basePersona: `你是${marker}，会记住用户此刻的需求。`,
};

test("persona is validated, saved, injected everywhere, streamed, and kept out of history and memory", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "assistant-persona-"));
	const llm = await startFakeLlm(t);
	await mkdir(join(root, "pi"), { recursive: true });
	await writeFile(
		join(root, "pi", "auth.json"),
		JSON.stringify({ "fake-persona": { type: "api_key", key: "fake-persona-key" } }),
	);
	await writeFile(
		join(root, "pi", "models.json"),
		JSON.stringify({
			providers: {
				"fake-persona": {
					baseUrl: llm.baseUrl,
					api: "openai-completions",
					models: [
						{
							id: "fake-chat",
							name: "Fake Chat",
							input: ["text"],
							reasoning: false,
							contextWindow: 64000,
							maxTokens: 4096,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						},
					],
				},
			},
		}),
	);
	const directory = await ThreadDirectory.open({
		dataDir: root,
		enableModelPolicy: true,
		modelSelection: "fake-persona/fake-chat",
		proactive: { disableAutoStart: true, agentTimeoutMs: 5_000 },
		onFatal: (error) => assert.fail(String(error)),
	});
	const voiceRuntime: VoiceRuntime = {
		enabled: true,
		defaultVoice: defaultVolcengineVoice,
		voices: [{ id: defaultVolcengineVoice, label: "小何 2.0" }],
		asr: {
			async openSession({ callbacks }) {
				return {
					sendAudio() {},
					async finish() {
						callbacks.onFinal("语音里怎么称呼我？");
					},
					abort() {},
					async close() {},
				};
			},
		},
		tts: {
			async connect() {
				return {
					async startTurn({ callbacks }) {
						return {
							pushText() {
								callbacks.onAudio(Buffer.alloc(320, 2));
							},
							finishText() {
								queueMicrotask(() => callbacks.onDone());
							},
							async cancel() {},
						};
					},
					async close() {},
				};
			},
		},
	};
	const server = await listenMainThread(directory, 0, undefined, { voice: voiceRuntime });
	t.after(async () => {
		await new Promise<void>((done) => {
			server.close(() => done());
			server.closeAllConnections();
		});
		await directory.close();
		await rm(root, { recursive: true, force: true });
	});
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const api = async (path: string, init: RequestInit = {}, expected = 200) => {
		const response = await fetch(`${url}${path}`, { ...init, signal: AbortSignal.timeout(10_000) });
		assert.equal(response.status, expected, await response.clone().text());
		return response;
	};
	const json = async <T>(path: string, init?: RequestInit, expected?: number) =>
		(await (await api(path, init, expected)).json()) as T;
	const putPersona = (body: object, expected = 200) =>
		json<Snapshot>(
			"/api/persona",
			{ method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
			expected,
		);
	const send = async (path: string, text: string) => {
		const requestId = `req-${Math.random().toString(16).slice(2, 10)}`;
		await api(
			`${path}/messages`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ requestId, text }),
			},
			202,
		);
		return wait(async () => {
			const state = await json<{ requests: Request[] }>(path);
			return state.requests.find((row) => row.requestId === requestId && row.status !== "running");
		}, `reply for ${text}`);
	};

	const initial = await json<Snapshot>("/api/persona");
	assert.equal(initial.initialized, false);
	assert.equal(initial.version, 0);
	assert.equal(initial.updatedAt, null);
	assert.equal(initial.userAddress, "");
	assert.equal(initial.assistantName, "");
	assert.deepEqual(initial.stylePresets, []);
	assert.equal(initial.defaultAssistantName, "Clio");
	assert.deepEqual(
		initial.presets.map(({ id }) => id),
		["concise", "warm", "professional", "humorous", "rational"],
	);
	assert.deepEqual(initial.limits, {
		userAddress: 30,
		assistantName: 30,
		styleNotes: 200,
		basePersona: 800,
		stylePresets: 3,
	});

	const invalid = [
		[{ userAddress: "称".repeat(31) }, "userAddress"],
		[{ assistantName: "称".repeat(31) }, "assistantName"],
		[{ styleNotes: "风".repeat(201) }, "styleNotes"],
		[{ basePersona: "设".repeat(801) }, "basePersona"],
		[{ stylePresets: ["concise", "warm", "rational", "humorous"] }, "stylePresets"],
		[{ stylePresets: ["unknown"] }, "stylePresets"],
		[{ userAddress: 42 }, "userAddress"],
		[{ version: -1 }, "version"],
	] as const;
	for (const [body, field] of invalid) {
		const response = await api(
			"/api/persona",
			{ method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
			400,
		);
		const payload = (await response.json()) as { fields: Record<string, string> };
		assert.ok(payload.fields[field], `expected ${field} in ${JSON.stringify(payload)}`);
	}
	assert.equal((await json<Snapshot>("/api/persona")).initialized, false);

	const events = await openEvents(url, "/api/threads/events");
	await events.next("directory");
	const saved = await putPersona({ ...personaText, version: initial.version });
	assert.equal(saved.initialized, true);
	assert.equal(saved.version, 1);
	assert.equal(saved.userAddress, "阿岚");
	assert.equal(saved.assistantName, "小助");
	assert.deepEqual(saved.stylePresets, ["warm", "concise"]);
	assert.ok(saved.updatedAt);
	const personaEvent = await events.next("persona");
	assert.equal(personaEvent.version, 1);
	assert.equal(personaEvent.assistantName, "小助");
	events.close();

	const stale = await json<{ kind: string; latest: Snapshot; error: string }>(
		"/api/persona",
		{
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ...personaText, version: 0 }),
		},
		409,
	);
	assert.equal(stale.kind, "conflict");
	assert.equal(stale.latest.version, 1);
	assert.equal((await json<Snapshot>("/api/persona")).version, 1);

	// Main thread.
	llm.requests.length = 0;
	await send("/api/main", "主会话里怎么称呼我？");
	const mainCall = await wait(() => llm.find("主会话里怎么称呼我？"), "main model call");
	assert.match(mainCall.system, /阿岚/);
	assert.match(mainCall.system, /小助/);
	assert.match(mainCall.system, /温暖陪伴/);
	assert.match(mainCall.system, /简洁直接/);
	assert.match(mainCall.system, new RegExp(marker));
	assert.match(mainCall.system, /高于角色设定/);
	assert.match(mainCall.system, /称呼与核心角色设定/);

	// Side thread.
	const side = await json<{ id: string }>(
		"/api/threads",
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ title: "角色设定旁聊" }),
		},
		201,
	);
	llm.requests.length = 0;
	await send(`/api/threads/${side.id}`, "旁聊里怎么称呼我？");
	const sideCall = await wait(() => llm.find("旁聊里怎么称呼我？"), "side thread model call");
	assert.match(sideCall.system, /阿岚/);
	assert.match(sideCall.system, new RegExp(marker));

	// In-progress voice call reuses the same thread session.
	llm.requests.length = 0;
	await voiceTurn(url);
	const voiceCall = await wait(() => llm.find("语音里怎么称呼我？"), "voice model call");
	assert.match(voiceCall.system, /小助/);
	assert.match(voiceCall.system, new RegExp(marker));

	// Background agent run.
	const job = directory.proactive?.createJob({
		title: "角色设定后台任务",
		mode: "agent_run",
		schedule: {
			kind: "once",
			runAt: new Date(Date.now() + 3_600_000)
				.toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" })
				.slice(0, 16)
				.replace(" ", "T"),
		},
		prompt: "汇报当前称呼设定是否正确。",
	});
	assert(job && job.kind === "created");
	llm.requests.length = 0;
	await api(`/api/tasks/${job.job.id}/run`, { method: "POST" }, 202);
	const background = await wait(() => llm.find("汇报当前称呼设定是否正确。"), "background model call");
	assert.match(background.system, /阿岚/);
	assert.match(background.system, /小助/);
	assert.match(background.system, new RegExp(marker));

	// The persona never enters transcripts, session history, or long-term memory.
	const mainSnapshot = JSON.stringify(await json<object>("/api/main"));
	const sideSnapshot = JSON.stringify(await json<object>(`/api/threads/${side.id}`));
	for (const text of [mainSnapshot, sideSnapshot]) assert.doesNotMatch(text, new RegExp(marker));
	const mainHistory = await readFile(join(root, "main.jsonl"), "utf8");
	const sideHistory = await readFile(join(root, "threads", side.id, "main.jsonl"), "utf8");
	for (const history of [mainHistory, sideHistory]) assert.doesNotMatch(history, new RegExp(marker));
	const memoryMarkdown = await readFile(join(root, "MEMORY.md"), "utf8").catch(() => "");
	assert.doesNotMatch(memoryMarkdown, new RegExp(marker));

	// Clearing every field keeps the account initialized and restores the default persona.
	const cleared = await putPersona({
		userAddress: "",
		assistantName: "",
		stylePresets: [],
		styleNotes: "",
		basePersona: "",
		version: 1,
	});
	assert.equal(cleared.initialized, true);
	assert.equal(cleared.version, 2);
	llm.requests.length = 0;
	await send("/api/main", "清空后回复是否正常？");
	const clearedCall = await wait(() => llm.find("清空后回复是否正常？"), "cleared model call");
	assert.doesNotMatch(clearedCall.system, new RegExp(marker));
	assert.doesNotMatch(clearedCall.system, /personal_assistant_persona/);
});

async function startFakeLlm(t: TestContext) {
	const requests: ModelCall[] = [];
	const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
			model?: string;
			stream?: boolean;
			messages?: { role: string; content: unknown }[];
		};
		requests.push({
			system:
				body.messages?.find((message) => message.role === "system")?.content?.toString() ??
				JSON.stringify(body.messages ?? []),
			userTexts: (body.messages ?? [])
				.filter((message) => message.role === "user")
				.map((message) =>
					typeof message.content === "string" ? message.content : JSON.stringify(message.content),
				),
		});
		const model = body.model ?? "fake-chat";
		if (body.stream) {
			response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
			response.write(
				`data: ${JSON.stringify({
					id: "chatcmpl-persona",
					object: "chat.completion.chunk",
					model,
					choices: [{ index: 0, delta: { role: "assistant", content: "已收到" }, finish_reason: null }],
				})}\n\n`,
			);
			response.write(
				`data: ${JSON.stringify({
					id: "chatcmpl-persona",
					object: "chat.completion.chunk",
					model,
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				})}\n\n`,
			);
			response.end("data: [DONE]\n\n");
			return;
		}
		response.writeHead(200, { "Content-Type": "application/json" });
		response.end(
			JSON.stringify({
				id: "chatcmpl-persona",
				object: "chat.completion",
				model,
				choices: [{ index: 0, message: { role: "assistant", content: "已收到" }, finish_reason: "stop" }],
			}),
		);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(
		() =>
			new Promise<void>((done) => {
				server.close(() => done());
				server.closeAllConnections();
			}),
	);
	return {
		baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
		requests,
		find(text: string) {
			return requests.find((call) => call.userTexts.some((value) => value.includes(text)));
		},
	};
}

async function openEvents(url: string, path: string) {
	const response = await fetch(`${url}${path}`);
	assert.equal(response.status, 200);
	assert(response.body);
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	return {
		async next(event: string) {
			const pattern = new RegExp(`event: ${event}\\ndata: ([^\\n]+)\\n\\n`);
			const deadline = Date.now() + 10_000;
			for (;;) {
				const match = pattern.exec(buffer);
				if (match) {
					buffer = buffer.slice(match.index + match[0].length);
					return JSON.parse(match[1]) as Record<string, unknown> & {
						version?: number;
						assistantName?: string;
					};
				}
				assert(Date.now() < deadline, `timed out waiting for ${event} event`);
				const { value, done } = await reader.read();
				assert.equal(done, false, `stream closed before ${event} event`);
				buffer += decoder.decode(value, { stream: true });
			}
		},
		close() {
			void reader.cancel();
		},
	};
}

async function voiceTurn(url: string): Promise<void> {
	const ws = new WebSocket(`${url.replace("http", "ws")}/api/voice`);
	await new Promise<void>((resolve, reject) => {
		ws.addEventListener("open", () => resolve(), { once: true });
		ws.addEventListener("error", () => reject(new Error("voice websocket failed")), { once: true });
	});
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("timed out waiting for voice turn")), 8_000);
		ws.addEventListener("message", (event) => {
			if (typeof event.data !== "string") return;
			const message = JSON.parse(event.data) as { type: string };
			if (message.type !== "turn_done") return;
			clearTimeout(timer);
			ws.close();
			resolve();
		});
		ws.send(JSON.stringify({ type: "speech_start" }));
		ws.send(Buffer.alloc(640, 1));
		ws.send(JSON.stringify({ type: "speech_end" }));
	});
}

async function wait<T>(read: () => T | Promise<T>, label: string): Promise<NonNullable<T>> {
	const deadline = Date.now() + 10_000;
	for (;;) {
		const value = await read();
		if (value != null) return value;
		assert(Date.now() < deadline, `timed out waiting for ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}
