// End-to-end tests for the realtime voice WebSocket gateway, auth tunneling, thread integration, and barge-in (ADR 0039).
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest, type Server } from "node:http";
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
	type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { AdminModelStore } from "../src/main-thread/admin-model-store.ts";
import { listenMainThread } from "../src/main-thread/http.ts";
import { openPiSession } from "../src/main-thread/pi-session.ts";
import { listenSharedWeb } from "../src/main-thread/shared-web.ts";
import { SharedWebAuthStore } from "../src/main-thread/shared-web-auth-store.ts";
import { ThreadDirectory } from "../src/main-thread/thread-directory.ts";
import type {
	AsrCallbacks,
	AsrContextTurn,
	AsrProvider,
	ServerVoiceMessage,
	TtsProvider,
	TtsTurnCallbacks,
	VoiceRuntime,
} from "../src/main-thread/voice-types.ts";
import { markPersonaInitialized } from "./persona-support.ts";

const origin = "https://assistant.example.test";
const primaryPass = "primary-password-123";
const secondaryPass = "secondary-password-456";
const defaultVoiceId = "zh_female_xiaohe_uranus_bigtts";

test("voice disabled: status reports disabled, upgrade rejects with voice_disabled, and text chat works", async (t) => {
	const app = await start(t, { enableVoice: false });
	const phone = await app.loginDevice("assistant", primaryPass, "Xiaomi 13", "android");

	const statusRes = await phone.request("/api/client/v1/voice/status");
	assert.equal(statusRes.status, 200);
	assert.deepEqual(await statusRes.json(), { enabled: false, defaultVoice: null, voices: [] });

	const rejected = await rawUpgrade(app.port, "/api/client/v1/voice", phone.token);
	assert.equal(rejected.status, 503);
	assert.equal(rejected.body?.code, "voice_disabled");

	// Text chat remains completely unaffected.
	const sent = await phone.request("/api/client/v1/main/messages", jsonBody({ requestId: "txt-1", text: "你好" }));
	assert.equal(sent.status, 202);
	await waitForRequestStatus(phone, "/api/client/v1/main", "txt-1", "completed");
});

test("upgrade auth, path isolation, archived/missing thread rejection, and single-call per-account mutex", async (t) => {
	const app = await start(t, { enableVoice: true });
	const alice1 = await app.loginDevice("assistant", primaryPass, "Xiaomi 13", "android");
	const alice2 = await app.loginDevice("assistant", primaryPass, "Xiaomi Pad", "android");
	const bob = await app.loginDevice("lxy", secondaryPass, "Pixel 9", "android");

	// Unauthenticated upgrade -> 401.
	const unauth = await rawUpgrade(app.port, "/api/client/v1/voice");
	assert.equal(unauth.status, 401);
	assert.equal(unauth.body?.code, "unauthorized");

	// Non-voice upgrade path -> 404.
	const wrongPath = await rawUpgrade(app.port, "/api/client/v1/events", alice1.token);
	assert.equal(wrongPath.status, 404);

	// Voice status reports enabled + defaultVoice.
	const statusRes = await alice1.request("/api/client/v1/voice/status");
	assert.equal(statusRes.status, 200);
	assert.deepEqual(await statusRes.json(), {
		enabled: true,
		defaultVoice: defaultVoiceId,
		voices: [{ id: defaultVoiceId, label: "小何 2.0" }],
	});

	// Missing thread -> 404.
	const missing = await rawUpgrade(
		app.port,
		"/api/client/v1/voice?threadId=00000000-0000-0000-0000-000000000000",
		alice1.token,
	);
	assert.equal(missing.status, 404);
	assert.equal(missing.body?.code, "thread_not_found");

	// Archived side thread -> 409.
	const created = await alice1.request("/api/client/v1/threads", jsonBody({ title: "已归档旁聊" }));
	assert.equal(created.status, 201);
	const { id: sideId } = (await created.json()) as { id: string };
	assert.equal((await alice1.request(`/api/client/v1/threads/${sideId}/archive`, jsonBody({}))).status, 200);
	const archived = await rawUpgrade(app.port, `/api/client/v1/voice?threadId=${sideId}`, alice1.token);
	assert.equal(archived.status, 409);
	assert.equal(archived.body?.code, "thread_archived");

	// First call for assistant succeeds.
	const ws1 = await connectVoice(app.port, "/api/client/v1/voice", alice1.token);
	const ready = await ws1.nextJson("ready");
	assert.equal(ready.type, "ready");
	assert.equal(ready.threadId, "main");
	assert.equal(ready.voice, defaultVoiceId);
	assert.equal(ready.sampleRate, 16000);
	assert.equal(ready.threadBusy, false);
	const state = await ws1.nextJson("state");
	assert.equal(state.type, "state");
	assert.equal(state.state, "listening");

	// Second concurrent call on same account is rejected with 409 voice_busy.
	const busy = await rawUpgrade(app.port, "/api/client/v1/voice", alice2.token);
	assert.equal(busy.status, 409);
	assert.equal(busy.body?.code, "voice_busy");

	// Different account (lxy) can still connect independently.
	const bobWs = await connectVoice(app.port, "/api/client/v1/voice", bob.token);
	assert.equal((await bobWs.nextJson("ready")).type, "ready");
	bobWs.close();

	// After closing first assistant call, alice2 can connect.
	ws1.sendJson({ type: "stop" });
	await ws1.closed;
	const ws2 = await connectVoice(app.port, "/api/client/v1/voice", alice2.token);
	assert.equal((await ws2.nextJson("ready")).type, "ready");
	ws2.close();
	await ws2.closed;
});

test("multi-turn voice Q&A persists plain text and applies ephemeral voice prompt and lowest non-off thinking only to voice turns", async (t) => {
	const seenCalls: { userText: string; reasoning: ModelThinkingLevel | undefined }[] = [];
	const app = await start(t, {
		enableVoice: true,
		enableReasoningModel: true,
		onModelCall: (userText, reasoning) => seenCalls.push({ userText, reasoning }),
	});
	const phone = await app.loginDevice("assistant", primaryPass, "Xiaomi 13", "android");
	const assistantDir = app.directories.get("assistant");
	assert(assistantDir);
	const mainThread = await assistantDir.thread("main");
	assert(mainThread);

	// Set persisted thinking level on the thread to high (using modelPolicy or session).
	const ws = await connectVoice(app.port, "/api/client/v1/voice", phone.token);
	await ws.nextJson("ready");
	await ws.nextJson("state");

	// Turn 1: Voice utterance.
	app.voice.assistant.asr.enqueueResult({ partial: "今天", final: "今天有什么安排" });
	ws.sendJson({ type: "speech_start" });
	ws.sendBinary(Buffer.alloc(3200, 1));
	ws.sendJson({ type: "speech_end" });

	const partial = await ws.nextJson("asr_partial");
	assert.equal(partial.type, "asr_partial");
	assert.equal(partial.text, "今天");

	const final = await ws.nextJson("asr_final");
	assert.equal(final.type, "asr_final");
	assert.equal(final.text, "今天有什么安排");

	const thinking = await ws.nextJson("state");
	assert.equal(thinking.type, "state");
	assert.equal(thinking.state, "thinking");

	const delta = await ws.nextJson("assistant_delta");
	assert.equal(delta.type, "assistant_delta");
	assert(delta.text.length > 0);

	const ttsStart = await ws.nextJson("tts_start");
	assert.equal(ttsStart.type, "tts_start");
	assert.equal(ttsStart.sampleRate, 16000);

	const audio = await ws.nextBinary();
	assert(audio.byteLength > 0);

	const ttsEnd = await ws.nextJson("tts_end");
	assert.equal(ttsEnd.type, "tts_end");
	assert.equal(ttsEnd.interrupted, false);

	const turnDone = await ws.nextJson("turn_done");
	assert.equal(turnDone.type, "turn_done");
	assert.equal(turnDone.status, "completed");

	const listeningAgain = await ws.nextJson("state");
	assert.equal(listeningAgain.type, "state");
	assert.equal(listeningAgain.state, "listening");

	// Close voice call, then send an ordinary text message.
	ws.sendJson({ type: "stop" });
	await ws.closed;

	const sentText = await phone.request(
		"/api/client/v1/main/messages",
		jsonBody({ requestId: "normal-text-1", text: "用文字详细列一下" }),
	);
	assert.equal(sentText.status, 202);
	await waitForRequestStatus(phone, "/api/client/v1/main", "normal-text-1", "completed");

	// Verify model call 1 (voice) had ephemeral voice prompt + minimal thinking,
	// while model call 2 (text) had NO voice prompt + original high thinking.
	assert.equal(seenCalls.length, 2);
	assert.match(seenCalls[0].userText, /<personal_assistant_voice_turn>/);
	assert.equal(seenCalls[0].reasoning, "minimal");
	assert.doesNotMatch(seenCalls[1].userText, /<personal_assistant_voice_turn>/);
	assert.equal(seenCalls[1].reasoning, "high");

	// Verify saved transcript stores raw plain text without ephemeral voice tag.
	const snapshot = (await (await phone.request("/api/client/v1/main")).json()) as {
		requests: { requestId: string; status: string; user: { text: string }; replies: { text: string }[] }[];
	};
	assert.equal(snapshot.requests.length, 2);
	assert.equal(snapshot.requests[0].user.text, "今天有什么安排");
	assert.equal(snapshot.requests[0].status, "completed");
	assert(snapshot.requests[0].replies[0].text.length > 0);
	assert.equal(snapshot.requests[1].user.text, "用文字详细列一下");
});

test("barge-in interrupt aborts in-flight generation or stops TTS only when text already completed", async (t) => {
	let releaseSlowModel: (() => void) | undefined;
	let slowModelAborted = false;
	const app = await start(t, {
		enableVoice: true,
		customStreamReply: (turnIndex, signal) => {
			if (turnIndex === 0) {
				// Case A: emits partial text then hangs until aborted.
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					const partial: AssistantMessage = {
						role: "assistant",
						content: [{ type: "text", text: "前半句已经说完。" }],
						api: "faux",
						provider: "faux",
						model: "faux-voice",
						usage: {
							input: 1,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 2,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: Date.now(),
					};
					stream.push({ type: "start", partial });
					stream.push({ type: "text_start", contentIndex: 0, partial });
					stream.push({ type: "text_delta", contentIndex: 0, delta: "前半句已经说完。", partial });
					const onAbort = () => {
						slowModelAborted = true;
						stream.push({
							type: "error",
							reason: "aborted",
							error: { ...partial, stopReason: "aborted" },
						});
						releaseSlowModel?.();
					};
					if (signal?.aborted) onAbort();
					else signal?.addEventListener("abort", onAbort, { once: true });
				});
				return stream;
			}
			// Case B & C: complete immediately with full text.
			return undefined;
		},
	});
	const phone = await app.loginDevice("assistant", primaryPass, "Xiaomi 13", "android");
	const ws = await connectVoice(app.port, "/api/client/v1/voice", phone.token);
	await ws.nextJson("ready");
	await ws.nextJson("state");

	// Case A: Interrupt while model is still generating.
	app.voice.assistant.asr.enqueueResult({ final: "讲个长故事" });
	ws.sendJson({ type: "speech_start" });
	ws.sendBinary(Buffer.alloc(3200, 2));
	ws.sendJson({ type: "speech_end" });

	const finalA = await ws.nextJson("asr_final");
	assert.equal(finalA.type, "asr_final");
	await ws.nextJson("tts_start");
	await ws.nextBinary();

	const abortedDone = new Promise<void>((resolve) => {
		releaseSlowModel = resolve;
	});
	ws.sendJson({ type: "interrupt", reason: "barge_in" });

	const ttsEndA = await ws.nextJson("tts_end");
	assert.equal(ttsEndA.type, "tts_end");
	assert.equal(ttsEndA.interrupted, true);
	const doneA = await ws.nextJson("turn_done");
	assert.equal(doneA.type, "turn_done");
	assert.equal(doneA.status, "interrupted");
	await abortedDone;
	assert.equal(slowModelAborted, true);
	assert.equal(app.voice.assistant.tts.cancelCount, 1);

	await waitForRequestStatus(phone, "/api/client/v1/main", finalA.requestId, "interrupted");

	// Case B: Text generation finishes, TTS stays open -> interrupt only stops TTS, keeps completed text.
	app.voice.assistant.tts.holdNextTurn = true;
	app.voice.assistant.asr.enqueueResult({ final: "天气怎么样" });
	ws.sendJson({ type: "speech_start" });
	ws.sendBinary(Buffer.alloc(3200, 3));
	ws.sendJson({ type: "speech_end" });

	const finalB = await ws.nextJson("asr_final");
	assert.equal(finalB.type, "asr_final");
	await ws.nextJson("tts_start");
	await ws.nextBinary();
	// Confirm thread request already finished as completed before interrupting TTS.
	await waitForRequestStatus(phone, "/api/client/v1/main", finalB.requestId, "completed");

	ws.sendJson({ type: "interrupt", reason: "barge_in" });
	const ttsEndB = await ws.nextJson("tts_end");
	assert.equal(ttsEndB.type, "tts_end");
	assert.equal(ttsEndB.interrupted, true);
	const doneB = await ws.nextJson("turn_done");
	assert.equal(doneB.type, "turn_done");
	assert.equal(doneB.status, "completed");
	assert.equal(app.voice.assistant.tts.cancelCount, 2);

	const snapshot = (await (await phone.request("/api/client/v1/main")).json()) as {
		requests: { requestId: string; status: string; replies: { text: string }[] }[];
	};
	const reqB = snapshot.requests.find((r) => r.requestId === finalB.requestId);
	assert.equal(reqB?.status, "completed");
	assert(reqB?.replies[0].text.includes("收到回复"));

	// Next voice turn immediately works after barge-in.
	app.voice.assistant.tts.holdNextTurn = false;
	app.voice.assistant.asr.enqueueResult({ final: "好的谢谢" });
	ws.sendJson({ type: "speech_start" });
	ws.sendBinary(Buffer.alloc(3200, 4));
	ws.sendJson({ type: "speech_end" });
	const doneC = await ws.nextJson("turn_done");
	assert.equal(doneC.type, "turn_done");
	assert.equal(doneC.status, "completed");

	ws.close();
	await ws.closed;
});

test("remote revoke, admin disable, and admin password change immediately disconnect active voice call", async (t) => {
	const app = await start(t, { enableVoice: true });
	const phone1 = await app.loginDevice("assistant", primaryPass, "Xiaomi 13", "android");
	const phone2 = await app.loginDevice("assistant", primaryPass, "Xiaomi Pad", "android");
	const lxyPhone = await app.loginDevice("lxy", secondaryPass, "Lxy Phone", "android");

	// 1. Remote device revoke kills active voice call immediately and releases slot.
	const ws2 = await connectVoice(app.port, "/api/client/v1/voice", phone2.token);
	await ws2.nextJson("ready");
	assert.equal((await phone1.request(`/api/client/devices/${phone2.device.id}`, { method: "DELETE" })).status, 200);
	await ws2.closed;

	// Slot is released: phone1 can connect immediately.
	const ws1 = await connectVoice(app.port, "/api/client/v1/voice", phone1.token);
	await ws1.nextJson("ready");
	ws1.close();
	await ws1.closed;

	// 2. Admin disable user kills active voice call immediately.
	const lxyWs = await connectVoice(app.port, "/api/client/v1/voice", lxyPhone.token);
	await lxyWs.nextJson("ready");
	const admin = await app.webSession("assistant", primaryPass);
	assert.equal(
		(
			await admin.request(
				"/api/admin/users/lxy/access",
				jsonBody({ mode: "disable", confirmPassword: primaryPass }, true),
			)
		).status,
		200,
	);
	await lxyWs.closed;

	// 3. Re-enable, reconnect, then admin password change kills active voice call immediately.
	assert.equal(
		(
			await admin.request(
				"/api/admin/users/lxy/access",
				jsonBody({ mode: "enable", confirmPassword: primaryPass }, true),
			)
		).status,
		200,
	);
	const lxyPhone2 = await app.loginDevice("lxy", secondaryPass, "Lxy Phone 2", "android");
	const lxyWs2 = await connectVoice(app.port, "/api/client/v1/voice", lxyPhone2.token);
	await lxyWs2.nextJson("ready");
	assert.equal(
		(
			await admin.request(
				"/api/admin/users/lxy/password",
				jsonBody({ newPassword: "new-secondary-pass-789", confirmPassword: primaryPass }, true),
			)
		).status,
		200,
	);
	await lxyWs2.closed;
});

test("heartbeat timeout disconnects unresponsive voice client and releases single-call slot", async (t) => {
	const app = await start(t, {
		enableVoice: true,
		heartbeatIntervalMs: 40,
		heartbeatTimeoutMs: 110,
	});
	const phone = await app.loginDevice("assistant", primaryPass, "Xiaomi 13", "android");

	// Connect with autoPong disabled so server pings go unanswered.
	const silentWs = await connectVoice(app.port, "/api/client/v1/voice", phone.token, { autoPong: false });
	await silentWs.nextJson("ready");
	await silentWs.closed;

	// Slot must now be released so a fresh connection succeeds.
	const nextWs = await connectVoice(app.port, "/api/client/v1/voice", phone.token);
	const ready = await nextWs.nextJson("ready");
	assert.equal(ready.type, "ready");
	nextWs.close();
	await nextWs.closed;
});

// --- Fake voice providers ---

class FakeAsrProvider implements AsrProvider {
	readonly #queue: { partial?: string; final: string }[] = [];
	readonly receivedContexts: AsrContextTurn[][] = [];

	enqueueResult(result: { partial?: string; final: string }): void {
		this.#queue.push(result);
	}

	async openSession(options: { sampleRate: number; context?: AsrContextTurn[]; callbacks: AsrCallbacks }) {
		if (options.context) this.receivedContexts.push(options.context);
		const scripted = this.#queue.shift() ?? { final: "默认识别文本" };
		let aborted = false;
		let receivedBytes = 0;
		return {
			sendAudio(pcm: Uint8Array) {
				receivedBytes += pcm.byteLength;
			},
			async finish() {
				if (aborted) return;
				assert(receivedBytes > 0, "expected audio bytes before speech_end");
				if (scripted.partial) options.callbacks.onPartial(scripted.partial);
				options.callbacks.onFinal(scripted.final);
			},
			abort() {
				aborted = true;
			},
			async close() {},
		};
	}
}

class FakeTtsProvider implements TtsProvider {
	cancelCount = 0;
	holdNextTurn = false;

	async connect() {
		const provider = this;
		return {
			async startTurn(options: {
				voice: string;
				speechRate?: number;
				sampleRate: number;
				callbacks: TtsTurnCallbacks;
			}) {
				let cancelled = false;
				const hold = provider.holdNextTurn;
				return {
					pushText(text: string) {
						if (cancelled || !text.trim()) return;
						options.callbacks.onAudio(Buffer.alloc(640, 7));
					},
					finishText() {
						if (cancelled || hold) return;
						queueMicrotask(() => {
							if (!cancelled) options.callbacks.onDone();
						});
					},
					async cancel() {
						if (cancelled) return;
						cancelled = true;
						provider.cancelCount++;
					},
				};
			},
			async close() {},
		};
	}
}

// --- Test harness ---

async function start(
	t: TestContext,
	options: {
		enableVoice: boolean;
		enableReasoningModel?: boolean;
		heartbeatIntervalMs?: number;
		heartbeatTimeoutMs?: number;
		onModelCall?: (userText: string, reasoning: ModelThinkingLevel | undefined) => void;
		customStreamReply?: (
			turnIndex: number,
			signal?: AbortSignal,
		) => ReturnType<typeof createAssistantMessageEventStream> | undefined;
	},
) {
	const root = await mkdtemp(join(tmpdir(), "realtime-voice-"));
	const authStore = new SharedWebAuthStore(join(root, "auth.db"));
	const adminStore = new AdminModelStore(join(root, "admin.db"));
	await authStore.setPassword("assistant", primaryPass);
	await authStore.setPassword("lxy", secondaryPass);

	const backends = new Map<string, string>();
	const directories = new Map<string, ThreadDirectory>();
	const servers: Server[] = [];
	const voiceControllers = {
		assistant: { asr: new FakeAsrProvider(), tts: new FakeTtsProvider() },
		lxy: { asr: new FakeAsrProvider(), tts: new FakeTtsProvider() },
	};

	t.after(async () => {
		for (const server of servers) {
			await new Promise<void>((done) => {
				server.close(() => done());
				server.closeAllConnections();
			});
		}
		for (const directory of directories.values()) await directory.close();
		adminStore.close();
		authStore.close();
		await rm(root, { recursive: true, force: true });
	});

	for (const username of ["assistant", "lxy"] as const) {
		const dataDir = join(root, username);
		markPersonaInitialized(dataDir);
		let turnIndex = 0;
		const directory = await ThreadDirectory.open({
			dataDir,
			proactive: { disableAutoStart: true },
			onFatal: (error) => assert.fail(String(error)),
			async openSession(manager) {
				const faux = fauxProvider({
					models: [
						{
							id: "faux-voice",
							reasoning: options.enableReasoningModel ?? false,
						},
					],
				});
				const model = faux.getModel() as Model<string>;
				const runtime = await ModelRuntime.create({
					credentials: new InMemoryCredentialStore(),
					modelsPath: null,
					modelsStorePath: join(dataDir, "models.json"),
					refreshOnCreate: false,
				});
				const provider = {
					...faux.provider,
					streamSimple: (
						m: Model<string>,
						context: { messages: { role: string; content: unknown }[] },
						opts?: { reasoning?: ModelThinkingLevel; signal?: AbortSignal },
					) => {
						const lastUser = [...context.messages].reverse().find((msg) => msg.role === "user");
						const userText =
							typeof lastUser?.content === "string"
								? lastUser.content
								: Array.isArray(lastUser?.content)
									? lastUser.content
											.map((part) =>
												typeof part === "object" && part && "text" in part ? String(part.text) : "",
											)
											.join("\n")
									: "";
						options.onModelCall?.(userText, opts?.reasoning);
						const idx = turnIndex++;
						const custom = options.customStreamReply?.(idx, opts?.signal);
						if (custom) return custom;
						faux.setResponses([fauxAssistantMessage(`收到回复 ${idx + 1}`)]);
						return faux.provider.streamSimple(m, context as never, opts as never);
					},
				};
				runtime.registerNativeProvider(provider as never);
				return openPiSession(manager, {
					model,
					modelRuntime: runtime,
					thinkingLevel: options.enableReasoningModel ? "high" : "off",
				});
			},
		});
		directories.set(username, directory);
		const socketPath = join(root, `${username}.sock`);
		const voiceRuntime: VoiceRuntime | undefined = options.enableVoice
			? {
					enabled: true,
					defaultVoice: defaultVoiceId,
					voices: [{ id: defaultVoiceId, label: "小何 2.0" }],
					asr: voiceControllers[username].asr,
					tts: voiceControllers[username].tts,
					heartbeatIntervalMs: options.heartbeatIntervalMs,
					heartbeatTimeoutMs: options.heartbeatTimeoutMs,
				}
			: undefined;
		servers.push(
			await listenMainThread(directory, socketPath, undefined, {
				trustProxyAuth: true,
				voice: voiceRuntime,
			}),
		);
		backends.set(username, socketPath);
	}

	const entrance = await listenSharedWeb(authStore, origin, backends, 0, { adminStore });
	servers.unshift(entrance);
	const port = (entrance.address() as AddressInfo).port;
	const url = `http://127.0.0.1:${port}`;

	const request = (path: string, init: RequestInit = {}) =>
		fetch(`${url}${path}`, { redirect: "manual", signal: AbortSignal.timeout(10_000), ...init });

	return {
		port,
		url,
		directories,
		voice: voiceControllers,
		request,
		async loginDevice(username: string, password: string, deviceName: string, platform: string) {
			const res = await request("/api/client/login", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ username, password, deviceName, platform }),
			});
			assert.equal(res.status, 201);
			const payload = (await res.json()) as {
				token: string;
				username: string;
				device: { id: string; deviceName: string; platform: string };
			};
			return {
				...payload,
				request: (path: string, init: RequestInit = {}) => {
					const headers = new Headers(init.headers);
					headers.set("authorization", `Bearer ${payload.token}`);
					return request(path, { ...init, headers });
				},
			};
		},
		async webSession(username: string, password: string) {
			const res = await request("/login", {
				method: "POST",
				headers: { origin },
				body: new URLSearchParams({ username, password }),
			});
			assert.equal(res.status, 303);
			const cookie = res.headers.get("set-cookie")?.split(";", 1)[0];
			assert(cookie);
			const page = await request("/", { headers: { cookie } });
			const secret = /name="assistant-session" content="([a-f0-9]{64})"/.exec(await page.text())?.[1];
			assert(secret);
			const prefix = `/_session/${secret}`;
			return {
				request: (path: string, init: RequestInit = {}) => {
					const headers = new Headers(init.headers);
					headers.set("cookie", cookie);
					return request(`${prefix}${path}`, { ...init, headers });
				},
			};
		},
	};
}

function jsonBody(data: object, withOrigin = false): RequestInit {
	return {
		method: "POST",
		headers: {
			"content-type": "application/json",
			...(withOrigin ? { origin } : {}),
		},
		body: JSON.stringify(data),
	};
}

async function waitForRequestStatus(
	client: { request: (path: string) => Promise<Response> },
	path: string,
	requestId: string,
	expected: string,
): Promise<void> {
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		const res = await client.request(path);
		const snap = (await res.json()) as { requests: { requestId: string; status: string }[] };
		const found = snap.requests.find((r) => r.requestId === requestId);
		if (found?.status === expected) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	assert.fail(`timed out waiting for ${requestId} to reach status ${expected}`);
}

// --- Minimal RFC 6455 test client for inspecting rejections, frames, and ping/pong ---

async function rawUpgrade(
	port: number,
	path: string,
	token?: string,
): Promise<{ status: number; body?: { code?: string; error?: string } }> {
	return new Promise((resolve, reject) => {
		const key = randomBytes(16).toString("base64");
		const req = httpRequest({
			host: "127.0.0.1",
			port,
			path,
			headers: {
				Upgrade: "websocket",
				Connection: "Upgrade",
				"Sec-WebSocket-Key": key,
				"Sec-WebSocket-Version": "13",
				...(token ? { Authorization: `Bearer ${token}` } : {}),
			},
		});
		req.once("upgrade", (_res, socket) => {
			socket.destroy();
			resolve({ status: 101 });
		});
		req.once("response", (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (chunk: Buffer) => chunks.push(chunk));
			res.once("end", () => {
				const raw = Buffer.concat(chunks).toString("utf8");
				let body: { code?: string; error?: string } | undefined;
				try {
					body = JSON.parse(raw) as { code?: string; error?: string };
				} catch {
					// non-JSON response
				}
				resolve({ status: res.statusCode ?? 0, body });
			});
		});
		req.once("error", reject);
		req.end();
	});
}

async function connectVoice(port: number, path: string, token: string, options: { autoPong?: boolean } = {}) {
	const autoPong = options.autoPong !== false;
	const key = randomBytes(16).toString("base64");
	const expectedAccept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");

	return new Promise<{
		sendJson: (payload: object) => void;
		sendBinary: (payload: Buffer) => void;
		nextJson: <K extends ServerVoiceMessage["type"]>(type?: K) => Promise<Extract<ServerVoiceMessage, { type: K }>>;
		nextBinary: () => Promise<Buffer>;
		close: () => void;
		closed: Promise<void>;
	}>((resolve, reject) => {
		const req = httpRequest({
			host: "127.0.0.1",
			port,
			path,
			headers: {
				Upgrade: "websocket",
				Connection: "Upgrade",
				"Sec-WebSocket-Key": key,
				"Sec-WebSocket-Version": "13",
				Authorization: `Bearer ${token}`,
			},
		});
		req.once("response", (res) => {
			reject(new Error(`unexpected HTTP ${res.statusCode} on voice upgrade`));
		});
		req.once("error", reject);
		req.once("upgrade", (res, socket, head) => {
			assert.equal(res.headers["sec-websocket-accept"], expectedAccept);
			let buffer: Buffer = head.byteLength > 0 ? Buffer.from(head) : Buffer.alloc(0);
			const jsonQueue: ServerVoiceMessage[] = [];
			const binaryQueue: Buffer[] = [];
			const waiters: (() => void)[] = [];
			let resolveClosed: (() => void) | undefined;
			const closed = new Promise<void>((r) => {
				resolveClosed = r;
			});
			const notify = () => {
				while (waiters.length > 0) waiters.shift()?.();
			};
			const writeClientFrame = (opcode: number, payload: Buffer) => {
				if (socket.destroyed) return;
				const mask = randomBytes(4);
				const len = payload.byteLength;
				const header =
					len < 126
						? Buffer.from([0x80 | opcode, 0x80 | len])
						: len < 65536
							? (() => {
									const h = Buffer.alloc(4);
									h[0] = 0x80 | opcode;
									h[1] = 0x80 | 126;
									h.writeUInt16BE(len, 2);
									return h;
								})()
							: (() => {
									const h = Buffer.alloc(10);
									h[0] = 0x80 | opcode;
									h[1] = 0x80 | 127;
									h.writeBigUInt64BE(BigInt(len), 2);
									return h;
								})();
				const masked = Buffer.allocUnsafe(len);
				for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
				socket.write(Buffer.concat([header, mask, masked]));
			};
			const drain = () => {
				while (buffer.byteLength >= 2) {
					const opcode = buffer[0] & 0x0f;
					let len = buffer[1] & 0x7f;
					let offset = 2;
					if (len === 126) {
						if (buffer.byteLength < 4) return;
						len = buffer.readUInt16BE(2);
						offset = 4;
					} else if (len === 127) {
						if (buffer.byteLength < 10) return;
						len = Number(buffer.readBigUInt64BE(2));
						offset = 10;
					}
					if (buffer.byteLength < offset + len) return;
					const payload = buffer.subarray(offset, offset + len);
					buffer = buffer.subarray(offset + len);
					if (opcode === 0x1) {
						jsonQueue.push(JSON.parse(payload.toString("utf8")) as ServerVoiceMessage);
						notify();
					} else if (opcode === 0x2) {
						binaryQueue.push(Buffer.from(payload));
						notify();
					} else if (opcode === 0x9) {
						if (autoPong) writeClientFrame(0xa, payload);
					} else if (opcode === 0x8) {
						socket.end();
						resolveClosed?.();
					}
				}
			};
			socket.on("data", (chunk: Buffer) => {
				buffer = buffer.byteLength === 0 ? chunk : Buffer.concat([buffer, chunk]);
				drain();
			});
			socket.once("close", () => {
				resolveClosed?.();
				notify();
			});
			socket.once("error", () => {
				resolveClosed?.();
				notify();
			});
			if (buffer.byteLength > 0) drain();

			resolve({
				sendJson(payload: object) {
					writeClientFrame(0x1, Buffer.from(JSON.stringify(payload), "utf8"));
				},
				sendBinary(payload: Buffer) {
					writeClientFrame(0x2, payload);
				},
				async nextJson<K extends ServerVoiceMessage["type"]>(
					type?: K,
				): Promise<Extract<ServerVoiceMessage, { type: K }>> {
					const deadline = Date.now() + 5000;
					while (Date.now() < deadline) {
						while (jsonQueue.length > 0) {
							const msg = jsonQueue.shift();
							if (!msg) break;
							if (!type || msg.type === type) return msg as Extract<ServerVoiceMessage, { type: K }>;
						}
						await new Promise<void>((r) => {
							const timer = setTimeout(r, 50);
							waiters.push(() => {
								clearTimeout(timer);
								r();
							});
						});
					}
					throw new Error(`timed out waiting for JSON frame ${type ?? "(any)"}`);
				},
				async nextBinary(): Promise<Buffer> {
					const deadline = Date.now() + 5000;
					while (Date.now() < deadline) {
						const bin = binaryQueue.shift();
						if (bin) return bin;
						await new Promise<void>((r) => {
							const timer = setTimeout(r, 50);
							waiters.push(() => {
								clearTimeout(timer);
								r();
							});
						});
					}
					throw new Error("timed out waiting for binary frame");
				},
				close() {
					writeClientFrame(0x8, Buffer.from([0x03, 0xe8]));
					socket.end();
				},
				closed,
			});
		});
		req.end();
	});
}
