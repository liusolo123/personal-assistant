// Cloud ASR (Aliyun DashScope fun-asr-realtime) and bidirectional TTS (Volcengine seed-tts-2.0) providers (ADR 0039).
import { randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import type {
	AsrCallbacks,
	AsrContextTurn,
	AsrProvider,
	AsrSession,
	TtsConnection,
	TtsProvider,
	TtsTurnCallbacks,
	TtsTurnSession,
} from "./voice-types.ts";

export const defaultAliyunAsrUrl = "wss://maas.qianwenaiapi.com/api-ws/v1/inference";
export const defaultAliyunAsrModel = "fun-asr-realtime";
export const defaultVolcengineTtsUrl = "wss://openspeech.bytedance.com/api/v3/plan/tts/bidirection";
export const defaultVolcengineResourceId = "seed-tts-2.0";
export const defaultVolcengineVoice = "zh_female_xiaohe_uranus_bigtts";

const maxAliyunContextTurns = 4;
const maxAliyunContextChars = 380;

// Node 24's built-in Undici WebSocket accepts `{ headers }` in the second argument.
type WebSocketWithHeadersCtor = new (url: string, options: { headers: Record<string, string> }) => WebSocket;

function openClientWebSocket(url: string, headers: Record<string, string>): WebSocket {
	const Ctor = WebSocket as unknown as WebSocketWithHeadersCtor;
	return new Ctor(url, { headers });
}

// --- Aliyun DashScope fun-asr-realtime ---

export type AliyunAsrConfig = {
	apiKey: string;
	url?: string;
	model?: string;
	vocabularyId?: string;
};

export class AliyunAsrProvider implements AsrProvider {
	readonly #apiKey: string;
	readonly #url: string;
	readonly #model: string;
	readonly #vocabularyId: string | undefined;

	constructor(config: AliyunAsrConfig) {
		this.#apiKey = config.apiKey;
		this.#url = config.url ?? defaultAliyunAsrUrl;
		this.#model = config.model ?? defaultAliyunAsrModel;
		this.#vocabularyId = config.vocabularyId;
	}

	async openSession(options: {
		sampleRate: number;
		context?: AsrContextTurn[];
		callbacks: AsrCallbacks;
	}): Promise<AsrSession> {
		const taskId = randomUUID();
		const ws = openClientWebSocket(this.#url, { Authorization: `Bearer ${this.#apiKey}` });
		let started = false;
		let finishRequested = false;
		let finishSent = false;
		let closed = false;
		let finalEmitted = false;
		const bufferedAudio: Uint8Array[] = [];
		const finalizedSentences: string[] = [];
		let lastSeenText = "";

		const formattedContext = formatAliyunContext(options.context);

		const sendFinishTask = () => {
			if (finishSent || closed || ws.readyState !== WebSocket.OPEN) return;
			finishSent = true;
			ws.send(
				JSON.stringify({
					header: {
						action: "finish-task",
						task_id: taskId,
						streaming: "duplex",
					},
					payload: { input: {} },
				}),
			);
		};

		const emitFinalOnce = () => {
			if (finalEmitted || closed) return;
			finalEmitted = true;
			const full = finalizedSentences.join("").trim() || lastSeenText.trim();
			options.callbacks.onFinal(full);
		};

		await new Promise<void>((resolve, reject) => {
			let settled = false;
			const failStart = (error: Error) => {
				if (settled) return;
				settled = true;
				closed = true;
				try {
					ws.close();
				} catch {
					// ignore close errors
				}
				reject(error);
			};

			ws.addEventListener("open", () => {
				if (closed) return;
				ws.send(
					JSON.stringify({
						header: {
							action: "run-task",
							task_id: taskId,
							streaming: "duplex",
						},
						payload: {
							task_group: "audio",
							task: "asr",
							function: "recognition",
							model: this.#model,
							parameters: {
								format: "pcm",
								sample_rate: options.sampleRate,
								...(this.#vocabularyId ? { vocabulary_id: this.#vocabularyId } : {}),
							},
							input: formattedContext.length > 0 ? { context: formattedContext } : {},
						},
					}),
				);
			});

			ws.addEventListener("message", (event) => {
				if (closed || typeof event.data !== "string") return;
				let msg: AliyunAsrEvent;
				try {
					msg = JSON.parse(event.data) as AliyunAsrEvent;
				} catch {
					return;
				}
				const eventName = msg.header?.event;
				if (eventName === "task-started") {
					started = true;
					if (!settled) {
						settled = true;
						resolve();
					}
					for (const chunk of bufferedAudio.splice(0)) {
						if (ws.readyState === WebSocket.OPEN) ws.send(chunk);
					}
					if (finishRequested) sendFinishTask();
					return;
				}
				if (eventName === "result-generated") {
					const sentence = msg.payload?.output?.sentence;
					if (!sentence || sentence.heartbeat) return;
					const text = typeof sentence.text === "string" ? sentence.text : "";
					if (!text) return;
					if (sentence.sentence_end) {
						finalizedSentences.push(text);
						lastSeenText = finalizedSentences.join("");
						options.callbacks.onPartial(lastSeenText);
					} else {
						lastSeenText = `${finalizedSentences.join("")}${text}`;
						options.callbacks.onPartial(lastSeenText);
					}
					return;
				}
				if (eventName === "task-finished") {
					emitFinalOnce();
					closed = true;
					ws.close();
					return;
				}
				if (eventName === "task-failed") {
					const err = new Error(msg.header?.error_message || "阿里云语音识别任务失败。");
					if (!settled) {
						failStart(err);
					} else if (!closed) {
						closed = true;
						options.callbacks.onError(err);
						ws.close();
					}
				}
			});

			ws.addEventListener("error", () => {
				const err = new Error("阿里云语音识别连接异常。");
				if (!settled) failStart(err);
				else if (!closed && !finalEmitted) {
					closed = true;
					options.callbacks.onError(err);
				}
			});

			ws.addEventListener("close", () => {
				if (!settled) {
					failStart(new Error("阿里云语音识别连接提前关闭。"));
				} else if (!closed && !finalEmitted) {
					if (finishRequested) emitFinalOnce();
					closed = true;
				}
			});
		});

		return {
			sendAudio(pcm: Uint8Array) {
				if (closed || finishRequested) return;
				const copy = new Uint8Array(pcm.byteLength);
				copy.set(pcm);
				if (!started) {
					bufferedAudio.push(copy);
				} else if (ws.readyState === WebSocket.OPEN) {
					ws.send(copy);
				}
			},
			async finish() {
				if (closed || finishRequested) return;
				finishRequested = true;
				if (started) sendFinishTask();
			},
			abort() {
				if (closed) return;
				closed = true;
				bufferedAudio.length = 0;
				try {
					ws.close();
				} catch {
					// ignore
				}
			},
			async close() {
				if (closed) return;
				closed = true;
				bufferedAudio.length = 0;
				try {
					ws.close();
				} catch {
					// ignore
				}
			},
		};
	}
}

type AliyunAsrEvent = {
	header?: { event?: string; error_message?: string };
	payload?: {
		output?: {
			sentence?: {
				text?: string;
				sentence_end?: boolean;
				heartbeat?: boolean;
			};
		};
	};
};

export function formatAliyunContext(
	context: AsrContextTurn[] | undefined,
): { role: "user" | "assistant"; content: { type: "input_text" | "text"; text: string }[] }[] {
	if (!context?.length) return [];
	// DashScope requires user to precede assistant and total <= 400 chars per turn.
	const trimmed: AsrContextTurn[] = [];
	for (const turn of context.slice(-maxAliyunContextTurns)) {
		const text = turn.text.replace(/\s+/g, " ").trim();
		if (!text) continue;
		if (trimmed.length === 0 && turn.role !== "user") continue;
		trimmed.push({ role: turn.role, text: text.slice(0, maxAliyunContextChars) });
	}
	return trimmed.map((turn) => ({
		role: turn.role,
		content: [
			{
				type: turn.role === "user" ? "input_text" : "text",
				text: turn.text,
			},
		],
	}));
}

// --- Volcengine Seed-TTS 2.0 Bidirectional Streaming ---

export const volcEvent = {
	startConnection: 1,
	finishConnection: 2,
	connectionStarted: 50,
	connectionFailed: 51,
	connectionFinished: 52,
	startSession: 100,
	cancelSession: 101,
	finishSession: 102,
	sessionStarted: 150,
	sessionCanceled: 151,
	sessionFinished: 152,
	sessionFailed: 153,
	taskRequest: 200,
	ttsSentenceStart: 350,
	ttsSentenceEnd: 351,
	ttsResponse: 352,
} as const;

export type VolcServerFrame =
	| { kind: "error"; errorCode: number; message: string }
	| { kind: "connection"; event: number; connectId?: string; payload: Buffer }
	| { kind: "session_json"; event: number; sessionId: string; payload: Buffer }
	| { kind: "session_audio"; event: number; sessionId: string; audio: Buffer };

export function speechRateToVolcOffset(rate: number | undefined): number {
	if (rate === undefined || !Number.isFinite(rate)) return 0;
	const offset = Math.round((rate - 1) * 100);
	return Math.max(-50, Math.min(100, offset));
}

export function encodeVolcFrame(event: number, payload: object, sessionId?: string): Buffer {
	const header = Buffer.from([0x11, 0x14, 0x10, 0x00]);
	const eventBuf = Buffer.alloc(4);
	eventBuf.writeInt32BE(event, 0);
	const payloadBuf = Buffer.from(JSON.stringify(payload), "utf8");
	const payloadLenBuf = Buffer.alloc(4);
	payloadLenBuf.writeUInt32BE(payloadBuf.byteLength, 0);
	if (sessionId !== undefined) {
		const idBuf = Buffer.from(sessionId, "utf8");
		const idLenBuf = Buffer.alloc(4);
		idLenBuf.writeUInt32BE(idBuf.byteLength, 0);
		return Buffer.concat([header, eventBuf, idLenBuf, idBuf, payloadLenBuf, payloadBuf]);
	}
	return Buffer.concat([header, eventBuf, payloadLenBuf, payloadBuf]);
}

export function decodeVolcFrame(raw: Buffer): VolcServerFrame | undefined {
	if (raw.byteLength < 8) return undefined;
	const headerSizeBytes = (raw[0] & 0x0f) * 4;
	if (raw.byteLength < headerSizeBytes + 4) return undefined;
	const msgType = (raw[1] >> 4) & 0x0f;
	const flags = raw[1] & 0x0f;
	const compression = raw[2] & 0x0f;
	let offset = headerSizeBytes;

	const decompress = (buf: Buffer) => (compression === 1 ? gunzipSync(buf) : buf);

	if (msgType === 0x0f) {
		const errorCode = raw.readUInt32BE(offset);
		offset += 4;
		if (raw.byteLength < offset + 4) return { kind: "error", errorCode, message: `Volcengine error ${errorCode}` };
		const len = raw.readUInt32BE(offset);
		offset += 4;
		const payload = decompress(raw.subarray(offset, offset + len));
		return { kind: "error", errorCode, message: payload.toString("utf8") || `Volcengine error ${errorCode}` };
	}

	if ((flags & 0x04) === 0 || raw.byteLength < offset + 4) return undefined;
	const event = raw.readInt32BE(offset);
	offset += 4;

	if (
		event === volcEvent.connectionStarted ||
		event === volcEvent.connectionFailed ||
		event === volcEvent.connectionFinished
	) {
		if (raw.byteLength < offset + 4) return { kind: "connection", event, payload: Buffer.alloc(0) };
		const firstLen = raw.readUInt32BE(offset);
		offset += 4;
		// ConnectionStarted / ConnectionFinished carry connectId then payload; ConnectionFailed may carry payload directly.
		if (offset + firstLen + 4 <= raw.byteLength && event !== volcEvent.connectionFailed) {
			const connectId = raw.subarray(offset, offset + firstLen).toString("utf8");
			offset += firstLen;
			const payloadLen = raw.readUInt32BE(offset);
			offset += 4;
			const payload = decompress(raw.subarray(offset, offset + payloadLen));
			return { kind: "connection", event, connectId, payload };
		}
		const payload = decompress(raw.subarray(offset, offset + firstLen));
		return { kind: "connection", event, payload };
	}

	if (raw.byteLength < offset + 4) return undefined;
	const sessionIdLen = raw.readUInt32BE(offset);
	offset += 4;
	if (raw.byteLength < offset + sessionIdLen + 4) return undefined;
	const sessionId = raw.subarray(offset, offset + sessionIdLen).toString("utf8");
	offset += sessionIdLen;
	const payloadLen = raw.readUInt32BE(offset);
	offset += 4;
	const payload = decompress(raw.subarray(offset, offset + payloadLen));

	if (msgType === 0x0b || event === volcEvent.ttsResponse) {
		return { kind: "session_audio", event, sessionId, audio: payload };
	}
	return { kind: "session_json", event, sessionId, payload };
}

export type VolcengineTtsConfig = {
	apiKey?: string;
	appKey?: string;
	accessKey?: string;
	resourceId?: string;
	url?: string;
};

type ActiveVolcTurn = {
	readonly sessionId: string;
	readonly voice: string;
	readonly sampleRate: number;
	readonly speechRateOffset: number;
	readonly callbacks: TtsTurnCallbacks;
	started: boolean;
	cancelled: boolean;
	finishRequested: boolean;
	finishSent: boolean;
	pendingText: string[];
	resolveCancel?: () => void;
};

export class VolcengineTtsProvider implements TtsProvider {
	readonly #apiKey: string | undefined;
	readonly #appKey: string | undefined;
	readonly #accessKey: string | undefined;
	readonly #resourceId: string;
	readonly #url: string;

	constructor(config: VolcengineTtsConfig) {
		this.#apiKey = config.apiKey;
		this.#appKey = config.appKey;
		this.#accessKey = config.accessKey;
		this.#resourceId = config.resourceId ?? defaultVolcengineResourceId;
		this.#url = config.url ?? defaultVolcengineTtsUrl;
	}

	async connect(): Promise<TtsConnection> {
		const headers: Record<string, string> = {
			"X-Api-Resource-Id": this.#resourceId,
			"X-Api-Connect-Id": randomUUID(),
		};
		if (this.#apiKey) {
			headers["x-api-key"] = this.#apiKey;
		} else {
			if (this.#appKey) headers["X-Api-App-Key"] = this.#appKey;
			if (this.#accessKey) headers["X-Api-Access-Key"] = this.#accessKey;
		}
		const ws = openClientWebSocket(this.#url, headers);
		ws.binaryType = "arraybuffer";

		let closed = false;
		const turns = new Map<string, ActiveVolcTurn>();

		const sendTaskText = (turn: ActiveVolcTurn, text: string) => {
			if (closed || turn.cancelled || ws.readyState !== WebSocket.OPEN) return;
			ws.send(
				encodeVolcFrame(
					volcEvent.taskRequest,
					{
						user: { uid: "assistant" },
						event: volcEvent.taskRequest,
						namespace: "BidirectionalTTS",
						req_params: {
							text,
							speaker: turn.voice,
							audio_params: {
								format: "pcm",
								sample_rate: turn.sampleRate,
								speech_rate: turn.speechRateOffset,
							},
						},
					},
					turn.sessionId,
				),
			);
		};

		const sendFinishSession = (turn: ActiveVolcTurn) => {
			if (closed || turn.cancelled || turn.finishSent || ws.readyState !== WebSocket.OPEN) return;
			turn.finishSent = true;
			ws.send(encodeVolcFrame(volcEvent.finishSession, {}, turn.sessionId));
		};

		await new Promise<void>((resolve, reject) => {
			let connected = false;
			const failConnect = (err: Error) => {
				if (connected) return;
				connected = true;
				closed = true;
				try {
					ws.close();
				} catch {
					// ignore
				}
				reject(err);
			};

			ws.addEventListener("open", () => {
				if (closed) return;
				ws.send(encodeVolcFrame(volcEvent.startConnection, {}));
			});

			ws.addEventListener("message", (event) => {
				if (closed) return;
				const raw =
					event.data instanceof ArrayBuffer
						? Buffer.from(event.data)
						: ArrayBuffer.isView(event.data)
							? Buffer.from(event.data.buffer, event.data.byteOffset, event.data.byteLength)
							: undefined;
				if (!raw) return;
				const frame = decodeVolcFrame(raw);
				if (!frame) return;

				if (frame.kind === "error") {
					const err = new Error(frame.message);
					if (!connected) {
						failConnect(err);
						return;
					}
					for (const turn of turns.values()) {
						if (!turn.cancelled) turn.callbacks.onError(err);
					}
					turns.clear();
					return;
				}

				if (frame.kind === "connection") {
					if (frame.event === volcEvent.connectionStarted && !connected) {
						connected = true;
						resolve();
					} else if (frame.event === volcEvent.connectionFailed) {
						failConnect(new Error(frame.payload.toString("utf8") || "火山引擎语音合成握手失败。"));
					}
					return;
				}

				const turn = turns.get(frame.sessionId);
				if (!turn) return;

				if (frame.kind === "session_audio") {
					if (!turn.cancelled && frame.audio.byteLength > 0) {
						turn.callbacks.onAudio(frame.audio);
					}
					return;
				}

				if (frame.event === volcEvent.sessionStarted) {
					turn.started = true;
					for (const text of turn.pendingText.splice(0)) sendTaskText(turn, text);
					if (turn.finishRequested) sendFinishSession(turn);
					return;
				}
				if (frame.event === volcEvent.sessionFinished) {
					turns.delete(frame.sessionId);
					if (!turn.cancelled) turn.callbacks.onDone();
					return;
				}
				if (frame.event === volcEvent.sessionCanceled) {
					turns.delete(frame.sessionId);
					turn.resolveCancel?.();
					return;
				}
				if (frame.event === volcEvent.sessionFailed) {
					turns.delete(frame.sessionId);
					if (!turn.cancelled) {
						turn.callbacks.onError(new Error(frame.payload.toString("utf8") || "火山引擎语音合成失败。"));
					}
				}
			});

			ws.addEventListener("error", () => {
				const err = new Error("火山引擎语音合成连接异常。");
				if (!connected) {
					failConnect(err);
					return;
				}
				closed = true;
				for (const turn of turns.values()) {
					if (!turn.cancelled) turn.callbacks.onError(err);
					turn.resolveCancel?.();
				}
				turns.clear();
			});

			ws.addEventListener("close", () => {
				if (!connected) {
					failConnect(new Error("火山引擎语音合成连接提前关闭。"));
					return;
				}
				closed = true;
				for (const turn of turns.values()) {
					if (!turn.cancelled) turn.callbacks.onError(new Error("火山引擎语音合成连接已断开。"));
					turn.resolveCancel?.();
				}
				turns.clear();
			});
		});

		return {
			async startTurn(options: {
				voice: string;
				speechRate?: number;
				sampleRate: number;
				callbacks: TtsTurnCallbacks;
			}): Promise<TtsTurnSession> {
				if (closed || ws.readyState !== WebSocket.OPEN) {
					throw new Error("语音合成连接已关闭。");
				}
				const sessionId = randomUUID();
				const turn: ActiveVolcTurn = {
					sessionId,
					voice: options.voice,
					sampleRate: options.sampleRate,
					speechRateOffset: speechRateToVolcOffset(options.speechRate),
					callbacks: options.callbacks,
					started: false,
					cancelled: false,
					finishRequested: false,
					finishSent: false,
					pendingText: [],
				};
				turns.set(sessionId, turn);
				ws.send(
					encodeVolcFrame(
						volcEvent.startSession,
						{
							user: { uid: "assistant" },
							event: volcEvent.startSession,
							namespace: "BidirectionalTTS",
							req_params: {
								speaker: turn.voice,
								audio_params: {
									format: "pcm",
									sample_rate: turn.sampleRate,
									speech_rate: turn.speechRateOffset,
								},
							},
						},
						sessionId,
					),
				);

				return {
					pushText(text: string) {
						if (closed || turn.cancelled || turn.finishRequested || !text.trim()) return;
						if (!turn.started) turn.pendingText.push(text);
						else sendTaskText(turn, text);
					},
					finishText() {
						if (closed || turn.cancelled || turn.finishRequested) return;
						turn.finishRequested = true;
						if (turn.started) sendFinishSession(turn);
					},
					async cancel() {
						if (turn.cancelled) return;
						turn.cancelled = true;
						turn.pendingText.length = 0;
						if (closed || ws.readyState !== WebSocket.OPEN) {
							turns.delete(sessionId);
							return;
						}
						ws.send(encodeVolcFrame(volcEvent.cancelSession, {}, sessionId));
						await new Promise<void>((resolve) => {
							const timer = setTimeout(() => {
								turns.delete(sessionId);
								resolve();
							}, 300);
							timer.unref();
							turn.resolveCancel = () => {
								clearTimeout(timer);
								resolve();
							};
						});
					},
				};
			},
			async close() {
				if (closed) return;
				closed = true;
				for (const turn of turns.values()) {
					turn.cancelled = true;
					turn.resolveCancel?.();
				}
				turns.clear();
				if (ws.readyState === WebSocket.OPEN) {
					ws.send(encodeVolcFrame(volcEvent.finishConnection, {}));
				}
				try {
					ws.close();
				} catch {
					// ignore
				}
			},
		};
	}
}
