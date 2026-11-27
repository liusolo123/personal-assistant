// Minimal RFC 6455 WebSocket server over Node's HTTP upgrade sockets with zero external dependencies.
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const wsMagicGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const defaultMaxPayloadBytes = 64 * 1024;
const maxControlPayloadBytes = 125;

export type WsHandlers = {
	onText?: (text: string) => void;
	onBinary?: (data: Buffer) => void;
	onPong?: (data: Buffer) => void;
	onClose?: (code: number, reason: string) => void;
	onError?: (error: Error) => void;
};

export function rejectUpgrade(socket: Duplex, status: number, body: { code?: string; error: string }): void {
	if (socket.destroyed) return;
	const payload = Buffer.from(JSON.stringify(body), "utf8");
	const statusText =
		status === 400
			? "Bad Request"
			: status === 401
				? "Unauthorized"
				: status === 403
					? "Forbidden"
					: status === 404
						? "Not Found"
						: status === 409
							? "Conflict"
							: status === 503
								? "Service Unavailable"
								: "Error";
	socket.end(
		`HTTP/1.1 ${status} ${statusText}\r\n` +
			"Content-Type: application/json; charset=utf-8\r\n" +
			"Cache-Control: no-store\r\n" +
			`Content-Length: ${payload.byteLength}\r\n` +
			"Connection: close\r\n\r\n" +
			payload.toString("utf8"),
	);
}

export function acceptWebSocket(
	request: IncomingMessage,
	socket: Duplex,
	head: Buffer,
	options: { maxPayloadBytes?: number } = {},
): WsConnection | undefined {
	const upgrade = request.headers.upgrade?.toLowerCase();
	const connection = request.headers.connection?.toLowerCase() ?? "";
	const version = request.headers["sec-websocket-version"];
	const key = request.headers["sec-websocket-key"];
	if (
		upgrade !== "websocket" ||
		!connection
			.split(",")
			.map((part) => part.trim())
			.includes("upgrade") ||
		version !== "13" ||
		typeof key !== "string" ||
		!/^[A-Za-z0-9+/]{22}==$/.test(key.trim())
	) {
		rejectUpgrade(socket, 400, { code: "invalid_upgrade", error: "无效的 WebSocket 升级请求。" });
		return undefined;
	}
	const accept = createHash("sha1").update(`${key.trim()}${wsMagicGuid}`).digest("base64");
	socket.write(
		"HTTP/1.1 101 Switching Protocols\r\n" +
			"Upgrade: websocket\r\n" +
			"Connection: Upgrade\r\n" +
			`Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
	);
	return new WsConnection(socket, head, options.maxPayloadBytes ?? defaultMaxPayloadBytes);
}

export class WsConnection {
	readonly #socket: Duplex;
	readonly #maxPayloadBytes: number;
	#handlers: WsHandlers = {};
	#buffer: Buffer = Buffer.alloc(0);
	#fragmentOpcode: number | null = null;
	#fragmentChunks: Buffer[] = [];
	#fragmentSize = 0;
	#closed = false;
	#closeSent = false;

	constructor(socket: Duplex, head: Buffer, maxPayloadBytes: number) {
		this.#socket = socket;
		this.#maxPayloadBytes = maxPayloadBytes;
		socket.on("data", (chunk: Buffer) => this.#onData(chunk));
		socket.on("end", () => {
			socket.destroy();
			this.#finishClose(1006, "");
		});
		socket.on("error", (error: Error) => {
			this.#handlers.onError?.(error);
			this.#finishClose(1006, "");
		});
		socket.on("close", () => this.#finishClose(1006, ""));
		if (head.byteLength > 0) queueMicrotask(() => this.#onData(head));
	}

	get closed(): boolean {
		return this.#closed;
	}

	setHandlers(handlers: WsHandlers): void {
		this.#handlers = handlers;
	}

	sendText(text: string): void {
		if (this.#closed || this.#closeSent) return;
		this.#writeFrame(0x1, Buffer.from(text, "utf8"));
	}

	sendBinary(data: Uint8Array): void {
		if (this.#closed || this.#closeSent) return;
		this.#writeFrame(0x2, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
	}

	ping(data: Uint8Array = Buffer.alloc(0)): void {
		if (this.#closed || this.#closeSent) return;
		const payload = Buffer.from(data.buffer, data.byteOffset, Math.min(data.byteLength, maxControlPayloadBytes));
		this.#writeFrame(0x9, payload);
	}

	close(code = 1000, reason = ""): void {
		if (this.#closed) return;
		if (!this.#closeSent) {
			this.#closeSent = true;
			const reasonBytes = Buffer.from(reason, "utf8").subarray(0, maxControlPayloadBytes - 2);
			const payload = Buffer.alloc(2 + reasonBytes.byteLength);
			payload.writeUInt16BE(code, 0);
			reasonBytes.copy(payload, 2);
			this.#writeFrame(0x8, payload);
		}
		this.#socket.end();
		this.#finishClose(code, reason);
	}

	destroy(): void {
		if (this.#closed) return;
		this.#socket.destroy();
		this.#finishClose(1006, "");
	}

	#writeFrame(opcode: number, payload: Buffer): void {
		if (this.#socket.destroyed) return;
		const len = payload.byteLength;
		let header: Buffer;
		if (len < 126) {
			header = Buffer.alloc(2);
			header[0] = 0x80 | opcode;
			header[1] = len;
		} else if (len < 65536) {
			header = Buffer.alloc(4);
			header[0] = 0x80 | opcode;
			header[1] = 126;
			header.writeUInt16BE(len, 2);
		} else {
			header = Buffer.alloc(10);
			header[0] = 0x80 | opcode;
			header[1] = 127;
			header.writeBigUInt64BE(BigInt(len), 2);
		}
		this.#socket.write(Buffer.concat([header, payload]));
	}

	#onData(chunk: Buffer): void {
		if (this.#closed) return;
		this.#buffer = this.#buffer.byteLength === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
		while (!this.#closed && this.#buffer.byteLength >= 2) {
			const b0 = this.#buffer[0];
			const b1 = this.#buffer[1];
			const fin = (b0 & 0x80) !== 0;
			const rsv = b0 & 0x70;
			const opcode = b0 & 0x0f;
			const masked = (b1 & 0x80) !== 0;
			if (rsv !== 0 || !masked) {
				this.close(1002, "protocol error");
				return;
			}
			let payloadLen = b1 & 0x7f;
			let offset = 2;
			if (payloadLen === 126) {
				if (this.#buffer.byteLength < 4) return;
				payloadLen = this.#buffer.readUInt16BE(2);
				offset = 4;
			} else if (payloadLen === 127) {
				if (this.#buffer.byteLength < 10) return;
				const big = this.#buffer.readBigUInt64BE(2);
				if (big > BigInt(this.#maxPayloadBytes)) {
					this.close(1009, "message too big");
					return;
				}
				payloadLen = Number(big);
				offset = 10;
			}
			if (opcode >= 0x8) {
				if (!fin || payloadLen > maxControlPayloadBytes) {
					this.close(1002, "invalid control frame");
					return;
				}
			} else if (payloadLen > this.#maxPayloadBytes) {
				this.close(1009, "message too big");
				return;
			}
			const frameLen = offset + 4 + payloadLen;
			if (this.#buffer.byteLength < frameLen) return;
			const mask = this.#buffer.subarray(offset, offset + 4);
			const payload = Buffer.allocUnsafe(payloadLen);
			for (let i = 0; i < payloadLen; i++) {
				payload[i] = this.#buffer[offset + 4 + i] ^ mask[i & 3];
			}
			this.#buffer = this.#buffer.subarray(frameLen);
			this.#handleFrame(fin, opcode, payload);
		}
	}

	#handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
		if (opcode === 0x8) {
			const code = payload.byteLength >= 2 ? payload.readUInt16BE(0) : 1000;
			const reason = payload.byteLength > 2 ? payload.subarray(2).toString("utf8") : "";
			this.close(code, reason);
			return;
		}
		if (opcode === 0x9) {
			if (!this.#closeSent) this.#writeFrame(0xa, payload);
			return;
		}
		if (opcode === 0xa) {
			this.#handlers.onPong?.(payload);
			return;
		}
		if (opcode === 0x1 || opcode === 0x2) {
			if (this.#fragmentOpcode !== null) {
				this.close(1002, "unexpected data frame");
				return;
			}
			if (fin) {
				this.#deliverMessage(opcode, payload);
				return;
			}
			this.#fragmentOpcode = opcode;
			this.#fragmentChunks = [payload];
			this.#fragmentSize = payload.byteLength;
			return;
		}
		if (opcode === 0x0) {
			if (this.#fragmentOpcode === null) {
				this.close(1002, "unexpected continuation frame");
				return;
			}
			this.#fragmentSize += payload.byteLength;
			if (this.#fragmentSize > this.#maxPayloadBytes) {
				this.close(1009, "message too big");
				return;
			}
			this.#fragmentChunks.push(payload);
			if (fin) {
				const combined = Buffer.concat(this.#fragmentChunks, this.#fragmentSize);
				const msgOpcode = this.#fragmentOpcode;
				this.#fragmentOpcode = null;
				this.#fragmentChunks = [];
				this.#fragmentSize = 0;
				this.#deliverMessage(msgOpcode, combined);
			}
			return;
		}
		this.close(1002, "unsupported opcode");
	}

	#deliverMessage(opcode: number, payload: Buffer): void {
		if (opcode === 0x1) {
			let text: string;
			try {
				text = new TextDecoder("utf-8", { fatal: true }).decode(payload);
			} catch {
				this.close(1007, "invalid utf-8");
				return;
			}
			this.#handlers.onText?.(text);
		} else {
			this.#handlers.onBinary?.(payload);
		}
	}

	#finishClose(code: number, reason: string): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#buffer = Buffer.alloc(0);
		this.#fragmentChunks = [];
		this.#handlers.onClose?.(code, reason);
	}
}
