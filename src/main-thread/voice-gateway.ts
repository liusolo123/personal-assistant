// Manages single-call-per-account realtime voice sessions over WebSocket (ADR 0039).
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { MainEvent, MainThread } from "./main-thread.ts";
import type { ThreadDirectory } from "./thread-directory.ts";
import { SpeechSanitizerChunker } from "./voice-speech.ts";
import {
	type AsrContextTurn,
	type AsrSession,
	type ClientVoiceMessage,
	type ServerVoiceMessage,
	type SpeechChunker,
	type TtsConnection,
	type TtsTurnSession,
	type VoiceCallState,
	type VoiceRuntime,
	type VoiceStatus,
	voiceSampleRate,
} from "./voice-types.ts";
import { acceptWebSocket, rejectUpgrade, type WsConnection } from "./ws-server.ts";

const defaultHeartbeatIntervalMs = 20_000;
const defaultHeartbeatTimeoutMs = 40_000;
const defaultSlowToolTransitionMs = 1_800;
const defaultMaxAudioFrameBytes = 64 * 1024;
const maxPendingAudioChunks = 50;
const maxAsrContextChars = 200;
const threadIdPattern = /^[0-9a-f-]{36}$/;

export function toolTransitionPhrase(label: string): string | undefined {
	if (!label || label === "正在思考") return undefined;
	switch (label) {
		case "正在搜索网页":
		case "正在读取网页":
			return "我帮你查一下网页，稍等。";
		case "正在操作工作区":
		case "正在生成文件":
			return "我在帮你处理文件，稍等一下。";
		case "正在处理目标与记录":
		case "正在更新长期记忆":
		case "正在管理定时任务":
			return "我帮你查一下记录，稍等。";
		case "正在查阅历史记录":
		case "正在整理旁聊":
			return "我翻一下之前的记录，稍等。";
		default:
			return "我正在处理，稍等一下。";
	}
}

type ActiveVoiceTurn = {
	readonly turnId: string;
	readonly requestId: string;
	readonly chunker: SpeechChunker;
	requestSettled: boolean;
	requestStatus?: "completed" | "interrupted" | "failed";
	interrupted: boolean;
	hasTextDelta: boolean;
	transitionSpoken: boolean;
	slowToolTimer?: NodeJS.Timeout;
	ttsStartPromise?: Promise<TtsTurnSession | undefined>;
	ttsSession?: TtsTurnSession;
	pendingTtsChunks: string[];
	ttsTextFinished: boolean;
	ttsStarted: boolean;
	ttsEnded: boolean;
	ttsDone: boolean;
};

export class VoiceGateway {
	readonly #directory: ThreadDirectory;
	readonly #runtime: VoiceRuntime | undefined;
	readonly #searchGrant: (() => boolean) | undefined;
	#active: VoiceSession | "opening" | undefined;
	#closed = false;

	constructor(directory: ThreadDirectory, runtime?: VoiceRuntime, searchGrant?: () => boolean) {
		this.#directory = directory;
		this.#runtime = runtime;
		this.#searchGrant = searchGrant;
	}

	status(): VoiceStatus {
		if (!this.#runtime?.enabled) {
			return { enabled: false, defaultVoice: null, voices: [] };
		}
		return {
			enabled: true,
			defaultVoice: this.#runtime.defaultVoice,
			voices: this.#runtime.voices,
		};
	}

	async handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
		if (this.#closed || !this.#runtime?.enabled) {
			rejectUpgrade(socket, 503, { code: "voice_disabled", error: "语音通话功能未启用。" });
			return;
		}
		const parsed = new URL(request.url ?? "", "http://localhost");
		const rawThreadId = parsed.searchParams.get("threadId");
		const threadId = rawThreadId === null ? "main" : rawThreadId;
		if (threadId !== "main" && !threadIdPattern.test(threadId)) {
			rejectUpgrade(socket, 400, { code: "invalid_thread", error: "无效的会话标识。" });
			return;
		}
		const info = this.#directory.info(threadId);
		if (!info) {
			rejectUpgrade(socket, 404, { code: "thread_not_found", error: "会话不存在。" });
			return;
		}
		if (info.state === "archived") {
			rejectUpgrade(socket, 409, { code: "thread_archived", error: "旁聊已归档，请先恢复后再发起语音通话。" });
			return;
		}
		if (this.#active !== undefined) {
			rejectUpgrade(socket, 409, { code: "voice_busy", error: "当前已有进行中的语音通话。" });
			return;
		}
		// Reserve the single active slot before any async boundary to prevent races.
		this.#active = "opening";
		let thread: MainThread | undefined;
		try {
			thread = await this.#directory.thread(threadId);
		} catch {
			this.#active = undefined;
			rejectUpgrade(socket, 503, { code: "thread_unavailable", error: "会话暂时不可用。" });
			return;
		}
		if (this.#closed || socket.destroyed) {
			this.#active = undefined;
			return;
		}
		if (!thread) {
			this.#active = undefined;
			rejectUpgrade(socket, 404, { code: "thread_not_found", error: "会话不存在。" });
			return;
		}
		if (this.#directory.info(threadId)?.state === "archived") {
			this.#active = undefined;
			rejectUpgrade(socket, 409, { code: "thread_archived", error: "旁聊已归档，请先恢复后再发起语音通话。" });
			return;
		}
		const maxAudioFrameBytes = this.#runtime.maxAudioFrameBytes ?? defaultMaxAudioFrameBytes;
		const ws = acceptWebSocket(request, socket, head, { maxPayloadBytes: maxAudioFrameBytes });
		if (!ws) {
			this.#active = undefined;
			return;
		}
		const session = new VoiceSession(ws, thread, threadId, this.#runtime, this.#searchGrant, () => {
			if (this.#active === session) this.#active = undefined;
		});
		this.#active = session;
		session.start();
	}

	async close(): Promise<void> {
		this.#closed = true;
		const active = this.#active;
		this.#active = undefined;
		if (active && active !== "opening") await active.shutdown();
	}
}

class VoiceSession {
	readonly #ws: WsConnection;
	readonly #thread: MainThread;
	readonly #threadId: string;
	readonly #runtime: VoiceRuntime;
	readonly #searchGrant: (() => boolean) | undefined;
	readonly #onEnded: () => void;
	readonly #now: () => number;
	readonly #heartbeatIntervalMs: number;
	readonly #heartbeatTimeoutMs: number;
	readonly #slowToolTransitionMs: number;
	readonly #maxAudioFrameBytes: number;
	readonly #unsubscribeThread: () => void;
	#heartbeatTimer: NodeJS.Timeout | undefined;
	#lastPongAt: number;
	#state: VoiceCallState = "listening";
	#voice: string;
	#speechRate: number | undefined;
	#asrSeq = 0;
	#asrSession: AsrSession | undefined;
	#asrOpening = false;
	#pendingAudio: Buffer[] = [];
	#pendingSpeechEnd = false;
	#ttsConnectionPromise: Promise<TtsConnection> | undefined;
	#ttsConnection: TtsConnection | undefined;
	#turn: ActiveVoiceTurn | undefined;
	#closed = false;

	constructor(
		ws: WsConnection,
		thread: MainThread,
		threadId: string,
		runtime: VoiceRuntime,
		searchGrant: (() => boolean) | undefined,
		onEnded: () => void,
	) {
		this.#ws = ws;
		this.#thread = thread;
		this.#threadId = threadId;
		this.#runtime = runtime;
		this.#searchGrant = searchGrant;
		this.#onEnded = onEnded;
		this.#now = runtime.now ?? Date.now;
		this.#heartbeatIntervalMs = runtime.heartbeatIntervalMs ?? defaultHeartbeatIntervalMs;
		this.#heartbeatTimeoutMs = runtime.heartbeatTimeoutMs ?? defaultHeartbeatTimeoutMs;
		this.#slowToolTransitionMs = runtime.slowToolTransitionMs ?? defaultSlowToolTransitionMs;
		this.#maxAudioFrameBytes = runtime.maxAudioFrameBytes ?? defaultMaxAudioFrameBytes;
		this.#voice = runtime.defaultVoice;
		this.#speechRate = runtime.defaultSpeechRate;
		this.#lastPongAt = this.#now();
		this.#unsubscribeThread = thread.subscribe((event) => this.#onThreadEvent(event));
	}

	start(): void {
		this.#ws.setHandlers({
			onText: (text) => this.#onClientText(text),
			onBinary: (data) => this.#onClientAudio(data),
			onPong: () => {
				this.#lastPongAt = this.#now();
			},
			onClose: () => {
				void this.#cleanup();
			},
			onError: () => {
				void this.#cleanup();
			},
		});
		this.#send({
			type: "ready",
			threadId: this.#threadId,
			voice: this.#voice,
			sampleRate: voiceSampleRate,
			threadBusy: this.#thread.busy,
			activeRequestId: this.#thread.activeRequestId ?? null,
		});
		this.#setState("listening", true);
		this.#heartbeatTimer = setInterval(() => this.#tickHeartbeat(), this.#heartbeatIntervalMs);
		this.#heartbeatTimer.unref();
	}

	async shutdown(): Promise<void> {
		this.#ws.close(1001, "server shutting down");
		await this.#cleanup();
	}

	#tickHeartbeat(): void {
		if (this.#closed) return;
		if (this.#now() - this.#lastPongAt >= this.#heartbeatTimeoutMs) {
			this.#ws.destroy();
			void this.#cleanup();
			return;
		}
		this.#ws.ping();
	}

	#onClientText(raw: string): void {
		if (this.#closed) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			this.#send({ type: "error", code: "invalid_json", message: "无效的控制消息格式。", recoverable: true });
			return;
		}
		const message = parseClientMessage(parsed);
		if (!message) {
			this.#send({ type: "error", code: "invalid_message", message: "不支持的控制消息类型。", recoverable: true });
			return;
		}
		if (message.type === "start") {
			if (message.voice && this.#runtime.voices.some((option) => option.id === message.voice)) {
				this.#voice = message.voice;
			}
			if (message.speechRate !== undefined) {
				this.#speechRate = message.speechRate;
			}
			return;
		}
		if (message.type === "speech_start") {
			if (this.#turn) this.#interruptTurn("barge_in");
			this.#beginAsrUtterance();
			return;
		}
		if (message.type === "speech_end") {
			this.#finishAsrUtterance();
			return;
		}
		if (message.type === "interrupt") {
			this.#interruptTurn(message.reason ?? "manual");
			return;
		}
		if (message.type === "stop") {
			this.#ws.close(1000, "stopped by client");
			void this.#cleanup();
		}
	}

	#onClientAudio(pcm: Buffer): void {
		if (this.#closed) return;
		if (pcm.byteLength === 0 || pcm.byteLength > this.#maxAudioFrameBytes || (pcm.byteLength & 1) !== 0) {
			this.#send({
				type: "error",
				code: "invalid_audio_frame",
				message: "音频帧格式或大小不正确。",
				recoverable: true,
			});
			return;
		}
		if (this.#asrSession) {
			this.#asrSession.sendAudio(pcm);
			return;
		}
		if (this.#asrOpening && this.#pendingAudio.length < maxPendingAudioChunks) {
			this.#pendingAudio.push(pcm);
		}
	}

	#beginAsrUtterance(): void {
		this.#abortAsr();
		const seq = ++this.#asrSeq;
		this.#asrOpening = true;
		this.#pendingAudio = [];
		this.#pendingSpeechEnd = false;
		const context = this.#recentAsrContext();
		void this.#runtime.asr
			.openSession({
				sampleRate: voiceSampleRate,
				context,
				callbacks: {
					onPartial: (text) => {
						if (this.#closed || seq !== this.#asrSeq) return;
						this.#send({ type: "asr_partial", text });
					},
					onFinal: (text) => {
						if (this.#closed || seq !== this.#asrSeq) return;
						const session = this.#asrSession;
						this.#asrSession = undefined;
						this.#asrOpening = false;
						this.#asrSeq++;
						if (session) void session.close().catch(() => {});
						this.#onAsrFinal(text);
					},
					onError: (error) => {
						if (this.#closed || seq !== this.#asrSeq) return;
						const session = this.#asrSession;
						this.#asrSession = undefined;
						this.#asrOpening = false;
						this.#asrSeq++;
						if (session) void session.close().catch(() => {});
						this.#send({
							type: "error",
							code: "asr_error",
							message: error.message || "语音识别暂时不可用。",
							recoverable: true,
						});
						if (!this.#turn) this.#setState("listening");
					},
				},
			})
			.then((session) => {
				if (this.#closed || seq !== this.#asrSeq) {
					void session.close().catch(() => {});
					return;
				}
				this.#asrOpening = false;
				this.#asrSession = session;
				const queued = this.#pendingAudio;
				this.#pendingAudio = [];
				for (const chunk of queued) session.sendAudio(chunk);
				if (this.#pendingSpeechEnd) {
					this.#pendingSpeechEnd = false;
					void session.finish().catch(() => {});
				}
			})
			.catch((error: unknown) => {
				if (this.#closed || seq !== this.#asrSeq) return;
				this.#asrOpening = false;
				this.#pendingAudio = [];
				this.#pendingSpeechEnd = false;
				this.#send({
					type: "error",
					code: "asr_error",
					message: error instanceof Error ? error.message : "语音识别连接失败。",
					recoverable: true,
				});
			});
	}

	#finishAsrUtterance(): void {
		if (this.#asrSession) {
			void this.#asrSession.finish().catch(() => {});
		} else if (this.#asrOpening) {
			this.#pendingSpeechEnd = true;
		}
	}

	#abortAsr(): void {
		this.#asrSeq++;
		this.#asrOpening = false;
		this.#pendingAudio = [];
		this.#pendingSpeechEnd = false;
		const session = this.#asrSession;
		this.#asrSession = undefined;
		if (session) {
			session.abort();
			void session.close().catch(() => {});
		}
	}

	#onAsrFinal(rawText: string): void {
		const text = rawText.trim();
		if (!text) {
			if (!this.#turn) this.#setState("listening");
			return;
		}
		if (this.#turn) this.#interruptTurn("barge_in");
		const turnId = randomUUID();
		const requestId = `voice-${turnId}`;
		const turn: ActiveVoiceTurn = {
			turnId,
			requestId,
			chunker: this.#runtime.createChunker?.() ?? new SpeechSanitizerChunker(),
			requestSettled: false,
			interrupted: false,
			hasTextDelta: false,
			transitionSpoken: false,
			pendingTtsChunks: [],
			ttsTextFinished: false,
			ttsStarted: false,
			ttsEnded: false,
			ttsDone: false,
		};
		this.#turn = turn;
		this.#send({ type: "asr_final", text, turnId, requestId });
		this.#setState("thinking");
		const receipt = this.#thread.accept(requestId, text, undefined, undefined, this.#searchGrant, { voice: true });
		if (!receipt) {
			this.#turn = undefined;
			this.#send({ type: "error", code: "enqueue_failed", message: "无法提交语音消息。", recoverable: true });
			this.#send({ type: "turn_done", turnId, requestId, status: "failed", error: "无法提交语音消息。" });
			this.#setState("listening");
		}
	}

	#onThreadEvent(event: MainEvent): void {
		if (this.#closed) return;
		const turn = this.#turn;
		if (!turn || turn.interrupted) return;
		if (event.type === "activity" && event.data.requestId === turn.requestId) {
			this.#send({
				type: "assistant_activity",
				turnId: turn.turnId,
				requestId: turn.requestId,
				label: event.data.label,
			});
			this.#updateSlowToolTimer(turn, event.data.label);
			return;
		}
		if (event.type === "delta" && event.data.requestId === turn.requestId) {
			turn.hasTextDelta = true;
			this.#clearSlowToolTimer(turn);
			this.#send({
				type: "assistant_delta",
				turnId: turn.turnId,
				requestId: turn.requestId,
				text: event.data.text,
			});
			for (const chunk of turn.chunker.push(event.data.text)) {
				this.#enqueueTtsChunk(turn, chunk);
			}
			return;
		}
		if (event.type === "request" && event.data.requestId === turn.requestId) {
			const { status, errorSummary } = event.data;
			if (status !== "completed" && status !== "interrupted" && status !== "failed") return;
			this.#clearSlowToolTimer(turn);
			turn.requestSettled = true;
			turn.requestStatus = status;
			if (status === "completed") {
				for (const chunk of turn.chunker.flush()) {
					this.#enqueueTtsChunk(turn, chunk);
				}
				turn.ttsTextFinished = true;
				if (!turn.ttsStartPromise) {
					this.#completeTurn(turn, "completed");
				} else if (turn.ttsDone) {
					this.#completeTurn(turn, "completed");
				} else if (turn.ttsSession) {
					turn.ttsSession.finishText();
				}
				return;
			}
			this.#cancelTurnTts(turn);
			this.#completeTurn(turn, status, errorSummary);
		}
	}

	#enqueueTtsChunk(turn: ActiveVoiceTurn, chunk: string): void {
		if (!chunk.trim() || turn.interrupted || this.#closed) return;
		turn.pendingTtsChunks.push(chunk);
		if (!turn.ttsStartPromise) {
			turn.ttsStartPromise = this.#startTtsTurn(turn);
		} else if (turn.ttsSession) {
			this.#flushPendingTts(turn);
		}
	}

	async #startTtsTurn(turn: ActiveVoiceTurn): Promise<TtsTurnSession | undefined> {
		try {
			const connection = await this.#ensureTtsConnection();
			if (this.#closed || turn.interrupted || this.#turn !== turn) return undefined;
			const session = await connection.startTurn({
				voice: this.#voice,
				speechRate: this.#speechRate,
				sampleRate: voiceSampleRate,
				callbacks: {
					onAudio: (pcm) => {
						if (this.#closed || turn.interrupted || this.#turn !== turn) return;
						if (!turn.ttsStarted) {
							turn.ttsStarted = true;
							this.#send({
								type: "tts_start",
								turnId: turn.turnId,
								requestId: turn.requestId,
								sampleRate: voiceSampleRate,
							});
							this.#setState("speaking");
						}
						this.#ws.sendBinary(pcm);
					},
					onDone: () => {
						if (this.#closed || turn.interrupted || this.#turn !== turn) return;
						turn.ttsDone = true;
						if (turn.ttsStarted && !turn.ttsEnded) {
							turn.ttsEnded = true;
							this.#send({
								type: "tts_end",
								turnId: turn.turnId,
								requestId: turn.requestId,
								interrupted: false,
							});
						}
						if (turn.requestSettled) {
							this.#completeTurn(turn, turn.requestStatus ?? "completed");
						}
					},
					onError: (error) => {
						if (this.#closed || turn.interrupted || this.#turn !== turn) return;
						turn.ttsDone = true;
						this.#send({
							type: "error",
							code: "tts_error",
							message: error.message || "语音合成暂时不可用。",
							recoverable: true,
						});
						if (turn.ttsStarted && !turn.ttsEnded) {
							turn.ttsEnded = true;
							this.#send({ type: "tts_end", turnId: turn.turnId, requestId: turn.requestId, interrupted: true });
						}
						if (turn.requestSettled) {
							this.#completeTurn(turn, turn.requestStatus ?? "completed");
						}
					},
				},
			});
			if (this.#closed || turn.interrupted || this.#turn !== turn) {
				void session.cancel().catch(() => {});
				return undefined;
			}
			turn.ttsSession = session;
			this.#flushPendingTts(turn);
			if (turn.ttsTextFinished) session.finishText();
			return session;
		} catch (error) {
			if (this.#closed || turn.interrupted || this.#turn !== turn) return undefined;
			turn.ttsDone = true;
			this.#send({
				type: "error",
				code: "tts_error",
				message: error instanceof Error ? error.message : "语音合成连接失败。",
				recoverable: true,
			});
			if (turn.requestSettled) {
				this.#completeTurn(turn, turn.requestStatus ?? "completed");
			}
			return undefined;
		}
	}

	#flushPendingTts(turn: ActiveVoiceTurn): void {
		if (!turn.ttsSession || turn.interrupted) return;
		while (turn.pendingTtsChunks.length > 0) {
			const chunk = turn.pendingTtsChunks.shift();
			if (chunk) turn.ttsSession.pushText(chunk);
		}
	}

	async #ensureTtsConnection(): Promise<TtsConnection> {
		if (this.#ttsConnection) return this.#ttsConnection;
		if (!this.#ttsConnectionPromise) {
			this.#ttsConnectionPromise = this.#runtime.tts.connect().then((conn) => {
				if (this.#closed) {
					void conn.close().catch(() => {});
					throw new Error("voice session closed");
				}
				this.#ttsConnection = conn;
				return conn;
			});
		}
		return this.#ttsConnectionPromise;
	}

	#clearSlowToolTimer(turn: ActiveVoiceTurn): void {
		if (!turn.slowToolTimer) return;
		clearTimeout(turn.slowToolTimer);
		turn.slowToolTimer = undefined;
	}

	#updateSlowToolTimer(turn: ActiveVoiceTurn, label: string | null): void {
		this.#clearSlowToolTimer(turn);
		if (!label || turn.transitionSpoken || turn.hasTextDelta || turn.ttsStarted) return;
		const phrase = toolTransitionPhrase(label);
		if (!phrase || this.#slowToolTransitionMs <= 0) return;
		turn.slowToolTimer = setTimeout(() => {
			turn.slowToolTimer = undefined;
			if (
				this.#closed ||
				turn.interrupted ||
				this.#turn !== turn ||
				turn.transitionSpoken ||
				turn.hasTextDelta ||
				turn.ttsStarted
			) {
				return;
			}
			turn.transitionSpoken = true;
			this.#enqueueTtsChunk(turn, phrase);
		}, this.#slowToolTransitionMs);
		turn.slowToolTimer.unref();
	}

	#cancelTurnTts(turn: ActiveVoiceTurn): void {
		this.#clearSlowToolTimer(turn);
		turn.pendingTtsChunks.length = 0;
		if (turn.ttsSession) {
			void turn.ttsSession.cancel().catch(() => {});
		} else if (turn.ttsStartPromise) {
			void turn.ttsStartPromise.then((session) => session?.cancel().catch(() => {})).catch(() => {});
		}
		if (turn.ttsStarted && !turn.ttsEnded) {
			turn.ttsEnded = true;
			this.#send({ type: "tts_end", turnId: turn.turnId, requestId: turn.requestId, interrupted: true });
		}
	}

	#interruptTurn(reason: "barge_in" | "manual"): void {
		const turn = this.#turn;
		if (turn) {
			this.#turn = undefined;
			turn.interrupted = true;
			this.#cancelTurnTts(turn);
			if (!turn.requestSettled) {
				this.#thread.stop(turn.requestId);
				this.#send({
					type: "turn_done",
					turnId: turn.turnId,
					requestId: turn.requestId,
					status: "interrupted",
				});
			} else {
				this.#send({
					type: "turn_done",
					turnId: turn.turnId,
					requestId: turn.requestId,
					status: turn.requestStatus ?? "completed",
				});
			}
			this.#setState("listening");
			return;
		}
		if (reason === "manual" && this.#thread.activeRequestId) {
			this.#thread.stop(this.#thread.activeRequestId);
		}
	}

	#completeTurn(turn: ActiveVoiceTurn, status: "completed" | "interrupted" | "failed", error?: string): void {
		if (this.#turn !== turn) return;
		this.#turn = undefined;
		this.#send({
			type: "turn_done",
			turnId: turn.turnId,
			requestId: turn.requestId,
			status,
			...(error ? { error } : {}),
		});
		this.#setState("listening");
	}

	#recentAsrContext(): AsrContextTurn[] {
		const turns: AsrContextTurn[] = [];
		const snapshot = this.#thread.snapshot({ limit: 2 });
		for (const req of snapshot.requests) {
			const userText = req.user.text?.trim();
			if (userText) turns.push({ role: "user", text: userText.slice(0, maxAsrContextChars) });
			const replyText = req.replies.at(-1)?.text.trim();
			if (replyText) turns.push({ role: "assistant", text: replyText.slice(0, maxAsrContextChars) });
		}
		return turns;
	}

	#setState(state: VoiceCallState, force = false): void {
		if (!force && this.#state === state) return;
		this.#state = state;
		this.#send({ type: "state", state });
	}

	#send(message: ServerVoiceMessage): void {
		if (this.#closed) return;
		this.#ws.sendText(JSON.stringify(message));
	}

	async #cleanup(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		if (this.#heartbeatTimer) {
			clearInterval(this.#heartbeatTimer);
			this.#heartbeatTimer = undefined;
		}
		this.#unsubscribeThread();
		this.#abortAsr();
		const turn = this.#turn;
		this.#turn = undefined;
		if (turn) {
			this.#clearSlowToolTimer(turn);
			turn.interrupted = true;
			turn.pendingTtsChunks.length = 0;
			if (turn.ttsSession) void turn.ttsSession.cancel().catch(() => {});
			if (!turn.requestSettled) this.#thread.stop(turn.requestId);
		}
		const conn = this.#ttsConnection;
		this.#ttsConnection = undefined;
		this.#ttsConnectionPromise = undefined;
		if (conn) await conn.close().catch(() => {});
		this.#onEnded();
	}
}

function parseClientMessage(value: unknown): ClientVoiceMessage | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	switch (record.type) {
		case "start": {
			const voice = typeof record.voice === "string" && record.voice.trim() ? record.voice.trim() : undefined;
			const speechRate =
				typeof record.speechRate === "number" &&
				Number.isFinite(record.speechRate) &&
				record.speechRate >= 0.5 &&
				record.speechRate <= 2.0
					? record.speechRate
					: undefined;
			return { type: "start", voice, speechRate };
		}
		case "speech_start":
			return { type: "speech_start" };
		case "speech_end":
			return { type: "speech_end" };
		case "interrupt": {
			const reason = record.reason === "barge_in" || record.reason === "manual" ? record.reason : undefined;
			return { type: "interrupt", reason };
		}
		case "stop":
			return { type: "stop" };
		default:
			return undefined;
	}
}
