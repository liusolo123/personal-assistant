// Test harness: a gateway on a temporary data directory plus a reader for its SSE stream.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GatewayEvent } from "../src/events.ts";
import { createGateway } from "../src/gateway.ts";
import type { State } from "../src/state/types.ts";

export type TestGateway = {
	url: string;
	close(): Promise<void>;
};

export type TestServer = TestGateway & {
	dataDir: string;
};

/** Creates a temporary data directory that a test owns and removes. */
export async function createTestDir(): Promise<string> {
	return mkdtemp(join(tmpdir(), "assistant-test-"));
}

/** Starts a gateway on `dataDir` with zero scripted delays and a random port. */
export async function startGateway(dataDir: string): Promise<TestGateway> {
	const gateway = createGateway({ dataDir, port: 0, delays: { reply: 0, delta: 0, approval: 0 } });
	const { url } = await gateway.start();
	return { url, close: () => gateway.close() };
}

/** Starts a gateway on a fresh temporary directory; closing it also removes the directory. */
export async function startTestServer(): Promise<TestServer> {
	const dataDir = await createTestDir();
	const gateway = await startGateway(dataDir);
	return {
		...gateway,
		dataDir,
		async close() {
			await gateway.close();
			await rm(dataDir, { recursive: true, force: true });
		},
	};
}

export async function getState(url: string): Promise<State> {
	const response = await fetch(`${url}/api/state`);
	assert.equal(response.status, 200);
	return (await response.json()) as State;
}

/** Polls the state endpoint until `check` accepts it, so tests never sleep for scripted work. */
export async function waitForState(
	url: string,
	check: (state: State) => boolean,
	what = "the expected state",
	timeoutMs = 3000,
): Promise<State> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const state = await getState(url);
		if (check(state)) return state;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

export async function postJson(url: string, path: string, body: unknown): Promise<Response> {
	return fetch(`${url}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

export async function postRaw(
	url: string,
	path: string,
	body: string,
	contentType = "application/json",
): Promise<Response> {
	return fetch(`${url}${path}`, {
		method: "POST",
		headers: { "content-type": contentType },
		body,
	});
}

/** Uploads raw bytes with the gateway's `x-filename` header. */
export async function uploadFile(
	url: string,
	path: string,
	data: Buffer,
	mime: string,
	filename: string,
): Promise<Response> {
	return fetch(`${url}${path}`, {
		method: "POST",
		headers: { "content-type": mime, "x-filename": encodeURIComponent(filename) },
		body: data,
	});
}

/** Reads one SSE connection as a queue of parsed events. */
export class EventStream {
	#reader: ReadableStreamDefaultReader<Uint8Array>;
	#buffer = "";
	#events: GatewayEvent[] = [];
	#waiters: Array<{ resolve: (event: GatewayEvent) => void; reject: (error: Error) => void }> = [];
	#failure: Error | undefined;

	constructor(body: ReadableStream<Uint8Array>) {
		this.#reader = body.getReader();
		void this.#pump();
	}

	/** The next event, or a timeout error so a broken contract never hangs the suite. */
	next(timeoutMs = 3000): Promise<GatewayEvent> {
		const queued = this.#events.shift();
		if (queued) return Promise.resolve(queued);
		if (this.#failure) return Promise.reject(this.#failure);
		return new Promise((resolve, reject) => {
			const waiter = {
				resolve: (event: GatewayEvent): void => {
					clearTimeout(timer);
					resolve(event);
				},
				reject: (error: Error): void => {
					clearTimeout(timer);
					reject(error);
				},
			};
			const timer = setTimeout(() => {
				this.#waiters = this.#waiters.filter((pending) => pending !== waiter);
				reject(new Error(`timed out after ${timeoutMs} ms waiting for an SSE event`));
			}, timeoutMs);
			this.#waiters.push(waiter);
		});
	}

	/** Skips events until one has the requested SSE event type. */
	async nextOfType<T extends GatewayEvent["type"]>(
		type: T,
		timeoutMs = 3000,
	): Promise<Extract<GatewayEvent, { type: T }>> {
		while (true) {
			const event = await this.next(timeoutMs);
			if (event.type === type) return event as Extract<GatewayEvent, { type: T }>;
		}
	}

	close(): void {
		void this.#reader.cancel().catch(() => {
			// The server may already have ended the socket; a failed cancel changes nothing for the test.
		});
	}

	async #pump(): Promise<void> {
		const decoder = new TextDecoder();
		try {
			while (true) {
				const { value, done } = await this.#reader.read();
				if (done) break;
				this.#buffer += decoder.decode(value, { stream: true });
				this.#drain();
			}
			this.#fail(new Error("the event stream closed"));
		} catch (error) {
			this.#fail(error instanceof Error ? error : new Error(String(error)));
		}
	}

	#drain(): void {
		let boundary = this.#buffer.indexOf("\n\n");
		while (boundary >= 0) {
			const block = this.#buffer.slice(0, boundary);
			this.#buffer = this.#buffer.slice(boundary + 2);
			const event = parseBlock(block);
			if (event) this.#deliver(event);
			boundary = this.#buffer.indexOf("\n\n");
		}
	}

	#deliver(event: GatewayEvent): void {
		const waiter = this.#waiters.shift();
		if (waiter) waiter.resolve(event);
		else this.#events.push(event);
	}

	#fail(error: Error): void {
		this.#failure = error;
		const waiters = this.#waiters;
		this.#waiters = [];
		for (const waiter of waiters) waiter.reject(error);
	}
}

function parseBlock(block: string): GatewayEvent | undefined {
	let data = "";
	for (const line of block.split("\n")) {
		if (line.startsWith("data:")) data += line.slice(5).trimStart();
	}
	if (data.length === 0) return undefined;
	return JSON.parse(data) as GatewayEvent;
}

/** Opens the SSE stream and asserts the transport headers. */
export async function openEvents(url: string): Promise<EventStream> {
	const response = await fetch(`${url}/api/events`);
	assert.equal(response.status, 200);
	assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
	assert.ok(response.body);
	return new EventStream(response.body);
}
