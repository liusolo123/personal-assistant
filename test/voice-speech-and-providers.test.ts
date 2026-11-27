// Tests speech sanitization, sentence chunking, env voice config, cloud ASR/TTS protocols, and slow-tool transitions (ADR 0039).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxProvider,
	InMemoryCredentialStore,
	type Model,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { listenMainThread } from "../src/main-thread/http.ts";
import { openPiSession } from "../src/main-thread/pi-session.ts";
import { ThreadDirectory } from "../src/main-thread/thread-directory.ts";
import { configuredVoice } from "../src/main-thread/voice-config.ts";
import { toolTransitionPhrase } from "../src/main-thread/voice-gateway.ts";
import {
	AliyunAsrProvider,
	defaultVolcengineVoice,
	speechRateToVolcOffset,
	VolcengineTtsProvider,
	volcEvent,
} from "../src/main-thread/voice-providers.ts";
import { SpeechSanitizerChunker, sanitizeSpeechText, screenNoticeText } from "../src/main-thread/voice-speech.ts";
import type { VoiceRuntime } from "../src/main-thread/voice-types.ts";
import { acceptWebSocket } from "../src/main-thread/ws-server.ts";

// --- 1. Table-driven speech sanitization & chunking tests ---

test("speech sanitization table-driven cases cover markdown, code, math, tables, URLs, and decimals", () => {
	const cases: { name: string; input: string; expectedContains: string[]; expectedAbsent: string[] }[] = [
		{
			name: "strips markdown headings, bold, italic, lists, and inline code",
			input: "## 今日重点\n- **完成** *语音* `TTS` 模块\n- ~~旧方案~~已移除",
			expectedContains: ["今日重点", "完成 语音 TTS 模块", "旧方案已移除"],
			expectedAbsent: ["##", "**", "*", "`", "~~", "- "],
		},
		{
			name: "skips fenced code block and inserts screen notice once",
			input: "下面是示例代码：\n```ts\nconst x = 1 + 2;\nconsole.log(x);\n```\n运行后即可生效。",
			expectedContains: ["下面是示例代码", screenNoticeText, "运行后即可生效。"],
			expectedAbsent: ["const x", "console.log", "```"],
		},
		{
			name: "skips block math formulas ($$ and \\[\\]) and deduplicates consecutive notices",
			input: "公式如下：\n$$\n\\int_0^1 x^2 dx = \\frac{1}{3}\n$$\n\\[\nE = mc^2\n\\]\n结论很简单。",
			expectedContains: ["公式如下", screenNoticeText, "结论很简单。"],
			expectedAbsent: ["\\int_0^1", "\\frac", "$$", "\\["],
		},
		{
			name: "handles inline math while preserving dollar prices",
			input: "价格是 $100 或 $5.99，变量 $x$ 满足 $\\frac{a}{b}$ 以及 \\(x^2\\)。",
			expectedContains: ["$100", "$5.99", "变量 x 满足 公式 以及 公式。"],
			expectedAbsent: ["\\frac", "\\("],
		},
		{
			name: "skips markdown tables and emits screen notice once",
			input: "对比结果：\n| 方案 | 延迟 |\n| --- | --- |\n| 混搭 | 577ms |\n| 单厂商 | 620ms |\n推荐混搭。",
			expectedContains: ["对比结果", screenNoticeText, "推荐混搭。"],
			expectedAbsent: ["| 方案", "577ms", "---"],
		},
		{
			name: "keeps markdown link label and replaces bare long URLs",
			input: "请查看 [官方文档](https://example.com/docs/v1/guide) 或访问 https://example.com/very/long/path?token=abc123。",
			expectedContains: ["请查看 官方文档", screenNoticeText],
			expectedAbsent: ["https://example.com"],
		},
	];

	for (const tc of cases) {
		const out = sanitizeSpeechText(tc.input);
		for (const expected of tc.expectedContains) {
			assert(out.includes(expected), `[${tc.name}] expected "${out}" to include "${expected}"`);
		}
		for (const absent of tc.expectedAbsent) {
			assert(!out.includes(absent), `[${tc.name}] expected "${out}" NOT to include "${absent}"`);
		}
	}

	// Verify consecutive skipped blocks produce only one notice.
	const consecutive = sanitizeSpeechText("```js\n1\n```\n| a | b |\n| - | - |\n| 1 | 2 |\n");
	assert.equal(consecutive.split(screenNoticeText).length - 1, 1);
});

test("streaming sentence chunker cuts first sentence early on comma and preserves decimals", () => {
	const chunker = new SpeechSanitizerChunker();
	// Stream small deltas to simulate token-by-token LLM output.
	const emitted: string[] = [];
	for (const token of [
		"今天",
		"北京天气",
		"非常不错，",
		"最高气温",
		"大约是 23.5 度，",
		"适合",
		"出门",
		"散步。",
		"Version v1.6 is ready. ",
		"Next step!",
	]) {
		emitted.push(...chunker.push(token));
	}
	emitted.push(...chunker.flush());

	// First chunk must cut early at the first comma once >= 10 chars? Wait: "今天北京天气非常不错，" is 11 chars >= 10!
	assert.equal(emitted[0], "今天北京天气非常不错，");
	// Decimal 23.5 must stay intact inside the second sentence.
	assert(emitted.some((c) => c.includes("23.5 度") && c.includes("适合出门散步。")));
	// English sentence punctuation splits cleanly without breaking v1.6.
	assert(emitted.some((c) => c.includes("v1.6 is ready.")));
	assert(emitted.some((c) => c.includes("Next step!")));
});

// --- 2. Environment config loader tests ---

test("configuredVoice loads env credentials cleanly and degrades when disabled or incomplete", () => {
	assert.equal(configuredVoice({}), undefined);
	assert.equal(configuredVoice({ ASSISTANT_VOICE_ENABLED: "0" }), undefined);
	assert.equal(
		configuredVoice({
			ASSISTANT_VOICE_ENABLED: "1",
			ASSISTANT_VOICE_ALIYUN_API_KEY: "only-asr-key",
		}),
		undefined,
	);

	const runtime = configuredVoice({
		ASSISTANT_VOICE_ENABLED: "1",
		ASSISTANT_VOICE_ALIYUN_API_KEY: "sk-aliyun-secret",
		ASSISTANT_VOICE_VOLC_APP_KEY: "volc-app-123",
		ASSISTANT_VOICE_VOLC_ACCESS_KEY: "volc-access-456",
		ASSISTANT_VOICE_SPEECH_RATE: "1.15",
		ASSISTANT_VOICE_VOICES: `${defaultVolcengineVoice}:小何 2.0,custom_voice_1:清朗男声`,
	});
	assert(runtime);
	assert.equal(runtime.enabled, true);
	assert.equal(runtime.defaultVoice, defaultVolcengineVoice);
	assert.equal(runtime.defaultSpeechRate, 1.15);
	assert.deepEqual(runtime.voices, [
		{ id: defaultVolcengineVoice, label: "小何 2.0" },
		{ id: "custom_voice_1", label: "清朗男声" },
	]);
	assert.equal(speechRateToVolcOffset(1.15), 15);
	assert.equal(speechRateToVolcOffset(0.8), -20);

	// TokenPlan single API Key mode (no App ID / Access Token required).
	const tokenPlanRuntime = configuredVoice({
		ASSISTANT_VOICE_ENABLED: "1",
		ASSISTANT_VOICE_ALIYUN_API_KEY: "sk-aliyun-secret",
		ASSISTANT_VOICE_VOLC_API_KEY: "volc-tokenplan-key",
	});
	assert(tokenPlanRuntime);
	assert.equal(tokenPlanRuntime.enabled, true);
	assert.equal(tokenPlanRuntime.defaultVoice, defaultVolcengineVoice);
});

// --- 3. Aliyun fun-asr-realtime WebSocket protocol test ---

test("AliyunAsrProvider streams PCM, sends conversation context, ignores heartbeats, and emits partial/final", async (t) => {
	let gotAuth: string | undefined;
	let gotRunTask: Record<string, unknown> | undefined;
	let gotAudioBytes = 0;
	let gotFinishTask = false;

	const server = createServer();
	server.on("upgrade", (req, socket, head) => {
		gotAuth = req.headers.authorization;
		const ws = acceptWebSocket(req, socket, head);
		if (!ws) return;
		ws.setHandlers({
			onText(raw) {
				const msg = JSON.parse(raw) as { header?: { action?: string; task_id?: string }; payload?: unknown };
				if (msg.header?.action === "run-task") {
					gotRunTask = msg as Record<string, unknown>;
					ws.sendText(
						JSON.stringify({ header: { task_id: msg.header.task_id, event: "task-started" }, payload: {} }),
					);
				} else if (msg.header?.action === "finish-task") {
					gotFinishTask = true;
					ws.sendText(
						JSON.stringify({
							header: { task_id: msg.header.task_id, event: "result-generated" },
							payload: { output: { sentence: { text: "", heartbeat: true } } },
						}),
					);
					ws.sendText(
						JSON.stringify({
							header: { task_id: msg.header.task_id, event: "result-generated" },
							payload: { output: { sentence: { text: "帮我查一下", sentence_end: false } } },
						}),
					);
					ws.sendText(
						JSON.stringify({
							header: { task_id: msg.header.task_id, event: "result-generated" },
							payload: { output: { sentence: { text: "帮我查一下明天的天气", sentence_end: true } } },
						}),
					);
					ws.sendText(
						JSON.stringify({ header: { task_id: msg.header.task_id, event: "task-finished" }, payload: {} }),
					);
				}
			},
			onBinary(chunk) {
				gotAudioBytes += chunk.byteLength;
			},
		});
	});
	await listenServer(t, server);
	const port = (server.address() as AddressInfo).port;

	const provider = new AliyunAsrProvider({
		apiKey: "test-aliyun-key",
		url: `ws://127.0.0.1:${port}/api-ws/v1/inference`,
	});

	const partials: string[] = [];
	let finalText = "";
	const done = new Promise<void>((resolve, reject) => {
		void provider
			.openSession({
				sampleRate: 16000,
				context: [
					{ role: "user", text: "我在上海" },
					{ role: "assistant", text: "好的，已记下你在上海。" },
				],
				callbacks: {
					onPartial: (text) => partials.push(text),
					onFinal: (text) => {
						finalText = text;
						resolve();
					},
					onError: reject,
				},
			})
			.then(async (session) => {
				session.sendAudio(Buffer.alloc(3200, 1));
				session.sendAudio(Buffer.alloc(3200, 2));
				await session.finish();
			})
			.catch(reject);
	});

	await done;
	assert.equal(gotAuth, "Bearer test-aliyun-key");
	assert.equal(gotAudioBytes, 6400);
	assert.equal(gotFinishTask, true);
	assert.deepEqual(partials, ["帮我查一下", "帮我查一下明天的天气"]);
	assert.equal(finalText, "帮我查一下明天的天气");
	const payload = (gotRunTask as { payload?: { model?: string; input?: { context?: unknown[] } } })?.payload;
	assert.equal(payload?.model, "fun-asr-realtime");
	assert.equal(payload?.input?.context?.length, 2);
});

// --- 4. Volcengine seed-tts-2.0 bidirectional binary protocol test ---

test("VolcengineTtsProvider reuses persistent connection across turns and supports CancelSession soft interrupt", async (t) => {
	let connectionCount = 0;
	let cancelEvents = 0;
	let seenHeaders: Record<string, string | string[] | undefined> = {};

	const server = createServer();
	server.on("upgrade", (req, socket, head) => {
		connectionCount++;
		seenHeaders = req.headers;
		const ws = acceptWebSocket(req, socket, head);
		if (!ws) return;
		ws.setHandlers({
			onBinary(raw) {
				const event = raw.readInt32BE(4);
				if (event === volcEvent.startConnection) {
					ws.sendBinary(buildMockVolcServerFrame(0x9, volcEvent.connectionStarted, "conn-1", Buffer.from("{}")));
					return;
				}
				if (event === volcEvent.finishConnection) {
					ws.sendBinary(buildMockVolcServerFrame(0x9, volcEvent.connectionFinished, "conn-1", Buffer.from("{}")));
					ws.close();
					return;
				}
				const sidLen = raw.readUInt32BE(8);
				const sessionId = raw.subarray(12, 12 + sidLen).toString("utf8");
				if (event === volcEvent.startSession) {
					ws.sendBinary(buildMockVolcServerFrame(0x9, volcEvent.sessionStarted, sessionId, Buffer.from("{}")));
				} else if (event === volcEvent.taskRequest) {
					ws.sendBinary(buildMockVolcServerFrame(0xb, volcEvent.ttsResponse, sessionId, Buffer.alloc(640, 9)));
				} else if (event === volcEvent.finishSession) {
					ws.sendBinary(buildMockVolcServerFrame(0x9, volcEvent.sessionFinished, sessionId, Buffer.from("{}")));
				} else if (event === volcEvent.cancelSession) {
					cancelEvents++;
					// Send a trailing audio chunk after cancel to confirm client drops it, then SessionCanceled.
					ws.sendBinary(buildMockVolcServerFrame(0xb, volcEvent.ttsResponse, sessionId, Buffer.alloc(640, 5)));
					ws.sendBinary(buildMockVolcServerFrame(0x9, volcEvent.sessionCanceled, sessionId, Buffer.from("{}")));
				}
			},
		});
	});
	await listenServer(t, server);
	const port = (server.address() as AddressInfo).port;

	const provider = new VolcengineTtsProvider({
		appKey: "volc-app",
		accessKey: "volc-access",
		url: `ws://127.0.0.1:${port}/api/v3/plan/tts/bidirection`,
	});

	const conn = await provider.connect();
	assert.equal(seenHeaders["x-api-app-key"], "volc-app");
	assert.equal(seenHeaders["x-api-access-key"], "volc-access");
	assert.equal(seenHeaders["x-api-resource-id"], "seed-tts-2.0");

	// Turn 1: cancel mid-turn via CancelSession.
	let turn1Audio = 0;
	let turn1Done = false;
	const firstAudio = new Promise<void>((resolve) => {
		void conn
			.startTurn({
				voice: defaultVolcengineVoice,
				speechRate: 1.1,
				sampleRate: 16000,
				callbacks: {
					onAudio(pcm) {
						turn1Audio += pcm.byteLength;
						resolve();
					},
					onDone() {
						turn1Done = true;
					},
					onError(err) {
						assert.fail(err.message);
					},
				},
			})
			.then(async (turn1) => {
				turn1.pushText("第一轮播报。");
				await firstAudio;
				await turn1.cancel();
			});
	});
	await firstAudio;
	// Wait briefly to ensure cancel completes and trailing chunk is dropped.
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(cancelEvents, 1);
	assert.equal(turn1Audio, 640);
	assert.equal(turn1Done, false);

	// Turn 2: reuses the exact same WebSocket connection and finishes normally.
	let turn2Audio = 0;
	const turn2Finished = new Promise<void>((resolve, reject) => {
		void conn
			.startTurn({
				voice: defaultVolcengineVoice,
				sampleRate: 16000,
				callbacks: {
					onAudio(pcm) {
						turn2Audio += pcm.byteLength;
					},
					onDone: resolve,
					onError: reject,
				},
			})
			.then((turn2) => {
				turn2.pushText("第二轮播报。");
				turn2.finishText();
			});
	});
	await turn2Finished;
	assert.equal(turn2Audio, 640);
	assert.equal(connectionCount, 1);
	await conn.close();
});

// --- 5. Slow-tool spoken transition mapping & end-to-end trigger test ---

test("toolTransitionPhrase maps non-thinking tools and excludes thinking", () => {
	assert.equal(toolTransitionPhrase("正在思考"), undefined);
	assert.equal(toolTransitionPhrase("正在搜索网页"), "我帮你查一下网页，稍等。");
	assert.equal(toolTransitionPhrase("正在读取网页"), "我帮你查一下网页，稍等。");
	assert.equal(toolTransitionPhrase("正在操作工作区"), "我在帮你处理文件，稍等一下。");
	assert.equal(toolTransitionPhrase("正在生成文件"), "我在帮你处理文件，稍等一下。");
	assert.equal(toolTransitionPhrase("正在处理目标与记录"), "我帮你查一下记录，稍等。");
	assert.equal(toolTransitionPhrase("正在更新长期记忆"), "我帮你查一下记录，稍等。");
	assert.equal(toolTransitionPhrase("正在管理定时任务"), "我帮你查一下记录，稍等。");
	assert.equal(toolTransitionPhrase("正在查阅历史记录"), "我翻一下之前的记录，稍等。");
	assert.equal(toolTransitionPhrase("正在整理旁聊"), "我翻一下之前的记录，稍等。");
	assert.equal(toolTransitionPhrase("正在使用工具"), "我正在处理，稍等一下。");
});

test("slow non-thinking tool triggers preset spoken transition once without polluting transcript, while thinking does not", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "voice-slow-tool-"));
	const ttsSpoken: string[] = [];
	let asrNext = "";
	let callCount = 0;

	const directory = await ThreadDirectory.open({
		dataDir: root,
		proactive: { disableAutoStart: true },
		onFatal: (error) => assert.fail(String(error)),
		async openSession(manager) {
			const faux = fauxProvider({ models: [{ id: "faux-tool", reasoning: true }] });
			const model = faux.getModel() as Model<string>;
			const runtime = await ModelRuntime.create({
				credentials: new InMemoryCredentialStore(),
				modelsPath: null,
				modelsStorePath: join(root, "models.json"),
				refreshOnCreate: false,
			});
			const slowSearchTool = {
				name: "web_search",
				label: "web_search",
				description: "slow mock search",
				parameters: Type.Object({ query: Type.String() }),
				async execute() {
					await new Promise((r) => setTimeout(r, 120));
					return { content: [{ type: "text" as const, text: "search result" }], details: {} };
				},
			};
			const provider = {
				...faux.provider,
				streamSimple: (m: Model<string>, context: unknown, opts?: unknown) => {
					const idx = callCount++;
					if (idx === 0) {
						// Turn 1 step 1: invoke slow web_search tool.
						const stream = createAssistantMessageEventStream();
						queueMicrotask(() => {
							const msg: AssistantMessage = {
								role: "assistant",
								content: [{ type: "toolCall", id: "tc-1", name: "web_search", arguments: { query: "news" } }],
								api: "faux",
								provider: "faux",
								model: "faux-tool",
								usage: zeroUsage(),
								stopReason: "toolUse",
								timestamp: Date.now(),
							};
							stream.push({ type: "start", partial: msg });
							stream.push({ type: "done", reason: "toolUse", message: msg });
						});
						return stream;
					}
					if (idx === 1) {
						// Turn 1 step 2: reply after tool completes.
						faux.setResponses([fauxAssistantMessage("查到了最新消息。")]);
						return faux.provider.streamSimple(m, context as never, opts as never);
					}
					// Turn 2: slow thinking only (no tool call) > 60ms -> must NOT emit transition phrase.
					const stream = createAssistantMessageEventStream();
					queueMicrotask(() => {
						const partial: AssistantMessage = {
							role: "assistant",
							content: [{ type: "thinking", thinking: "思考中" }],
							api: "faux",
							provider: "faux",
							model: "faux-tool",
							usage: zeroUsage(),
							stopReason: "stop",
							timestamp: Date.now(),
						};
						stream.push({ type: "start", partial });
						stream.push({ type: "thinking_start", contentIndex: 0, partial });
						stream.push({ type: "thinking_delta", contentIndex: 0, delta: "思考中", partial });
						setTimeout(() => {
							const doneMsg: AssistantMessage = {
								...partial,
								content: [
									{ type: "thinking", thinking: "思考中" },
									{ type: "text", text: "直接回答。" },
								],
							};
							stream.push({ type: "thinking_end", contentIndex: 0, content: "思考中", partial: doneMsg });
							stream.push({ type: "text_start", contentIndex: 1, partial: doneMsg });
							stream.push({ type: "text_delta", contentIndex: 1, delta: "直接回答。", partial: doneMsg });
							stream.push({ type: "done", reason: "stop", message: doneMsg });
						}, 120);
					});
					return stream;
				},
			};
			runtime.registerNativeProvider(provider as never);
			return openPiSession(manager, {
				model,
				modelRuntime: runtime,
				customTools: [slowSearchTool],
				tools: ["web_search"],
			});
		},
	});

	const voiceRuntime: VoiceRuntime = {
		enabled: true,
		defaultVoice: defaultVolcengineVoice,
		voices: [{ id: defaultVolcengineVoice, label: "小何 2.0" }],
		slowToolTransitionMs: 50,
		asr: {
			async openSession({ callbacks }) {
				return {
					sendAudio() {},
					async finish() {
						callbacks.onFinal(asrNext);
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
							pushText(text) {
								ttsSpoken.push(text);
								callbacks.onAudio(Buffer.alloc(320, 3));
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
	let ws: WebSocket | undefined;
	t.after(async () => {
		ws?.close();
		await new Promise<void>((done) => {
			server.close(() => done());
			server.closeAllConnections();
		});
		await directory.close();
		await rm(root, { recursive: true, force: true });
	});

	const port = (server.address() as AddressInfo).port;
	ws = new WebSocket(`ws://127.0.0.1:${port}/api/voice`);
	const turnDoneEvents: { status: string }[] = [];
	const waitForTurnDone = (expectedCount: number) =>
		new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("timed out waiting for turn_done")), 5000);
			const check = () => {
				if (turnDoneEvents.length >= expectedCount) {
					clearTimeout(timer);
					resolve();
				} else {
					setTimeout(check, 20);
				}
			};
			check();
		});
	ws.addEventListener("message", (event) => {
		if (typeof event.data !== "string") return;
		const msg = JSON.parse(event.data) as { type: string; status?: string };
		if (msg.type === "turn_done") turnDoneEvents.push({ status: msg.status ?? "" });
	});
	await new Promise<void>((resolve, reject) => {
		ws.addEventListener("open", () => resolve(), { once: true });
		ws.addEventListener("error", () => reject(new Error("ws error")), { once: true });
	});

	// Turn 1: slow web_search tool (>50ms) triggers preset spoken transition once.
	asrNext = "帮我搜一下新闻";
	ws.send(JSON.stringify({ type: "speech_start" }));
	ws.send(Buffer.alloc(640, 1));
	ws.send(JSON.stringify({ type: "speech_end" }));
	await waitForTurnDone(1);

	assert.equal(ttsSpoken[0], "我帮你查一下网页，稍等。");
	assert.equal(ttsSpoken[1], "查到了最新消息。");

	// Turn 2: slow thinking (>50ms) must NOT emit any transition phrase.
	ttsSpoken.length = 0;
	asrNext = "想一个问题";
	ws.send(JSON.stringify({ type: "speech_start" }));
	ws.send(Buffer.alloc(640, 1));
	ws.send(JSON.stringify({ type: "speech_end" }));
	await waitForTurnDone(2);

	assert.deepEqual(ttsSpoken, ["直接回答。"]);

	// Transcript must NOT contain the preset spoken transition phrase.
	const mainThread = await directory.thread("main");
	assert(mainThread);
	const snap = mainThread.snapshot();
	const finalReply = snap.requests[0].replies.at(-1)?.text ?? "";
	assert.equal(finalReply, "查到了最新消息。");
	assert(!finalReply.includes("我帮你查一下网页"));

	ws.close();
});

// --- Helpers ---

async function listenServer(t: TestContext, server: Server): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			resolve();
		});
	});
	t.after(async () => {
		await new Promise<void>((done) => {
			server.close(() => done());
			server.closeAllConnections();
		});
	});
}

function buildMockVolcServerFrame(msgType: number, event: number, id: string, payload: Buffer): Buffer {
	const header = Buffer.from([0x11, (msgType << 4) | 0x04, 0x00, 0x00]);
	const eventBuf = Buffer.alloc(4);
	eventBuf.writeInt32BE(event, 0);
	const idBuf = Buffer.from(id, "utf8");
	const idLenBuf = Buffer.alloc(4);
	idLenBuf.writeUInt32BE(idBuf.byteLength, 0);
	const payloadLenBuf = Buffer.alloc(4);
	payloadLenBuf.writeUInt32BE(payload.byteLength, 0);
	return Buffer.concat([header, eventBuf, idLenBuf, idBuf, payloadLenBuf, payload]);
}

function zeroUsage() {
	return {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}
