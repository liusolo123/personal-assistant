// A headless Chromium harness for the render-only smoke test, driven over the DevTools protocol.
// The binary comes from `CHROMIUM_BIN`, else `chromium-docker`; without either the browser test is skipped.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The Chromium binary, or undefined when this machine has none. */
export const CHROMIUM = findChromium();

function findChromium(): string | undefined {
	for (const candidate of [process.env.CHROMIUM_BIN, "chromium-docker"]) {
		if (candidate === undefined) continue;
		try {
			execFileSync(candidate, ["--version"], { stdio: "ignore", timeout: 30_000 });
			return candidate;
		} catch {
			// Not there.
		}
	}
	return undefined;
}

type Socket = {
	send(data: string): void;
	addEventListener(type: "open", listener: () => void): void;
	addEventListener(type: "message", listener: (event: { data: string }) => void): void;
	addEventListener(type: "error", listener: (event: unknown) => void): void;
	close(): void;
};

// Node has a global WebSocket at runtime; @types/node 22 does not declare it yet.
const SocketConstructor = (globalThis as unknown as { WebSocket?: new (url: string) => Socket }).WebSocket;

type CdpMessage = {
	id?: number;
	result?: unknown;
	error?: { message: string };
	method?: string;
	params?: Record<string, unknown>;
};

/** One headless Chromium page with the calls the smoke test needs. */
export class Browser {
	#process: ChildProcess;
	#profile: string;
	#socket: Socket;
	#pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
	#nextId = 0;
	#consoleErrors: string[] = [];

	private constructor(child: ChildProcess, profile: string, socket: Socket) {
		this.#process = child;
		this.#profile = profile;
		this.#socket = socket;
		socket.addEventListener("message", (event) => this.#receive(JSON.parse(event.data) as CdpMessage));
	}

	/** Starts Chromium and attaches to its first page. */
	static async start(): Promise<Browser> {
		if (CHROMIUM === undefined) throw new Error("no Chromium: set CHROMIUM_BIN");
		if (SocketConstructor === undefined) throw new Error("this Node has no global WebSocket client");
		const profile = mkdtempSync(join(tmpdir(), "assistant-browser-"));
		const child = spawn(
			CHROMIUM,
			[
				"--headless=new",
				"--no-sandbox",
				"--disable-gpu",
				"--disable-dev-shm-usage",
				"--remote-debugging-address=127.0.0.1",
				"--remote-debugging-port=0",
				`--user-data-dir=${profile}`,
				"about:blank",
			],
			{ stdio: "ignore" },
		);
		const portFile = join(profile, "DevToolsActivePort");
		await poll(
			() => existsSync(portFile) && readFileSync(portFile, "utf8").includes("\n"),
			30_000,
			"Chromium's port",
		);
		const port = readFileSync(portFile, "utf8").split("\n")[0];
		const targets = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as {
			type: string;
			webSocketDebuggerUrl: string;
		}[];
		const target = targets.find((candidate) => candidate.type === "page") ?? targets[0];
		if (target === undefined) throw new Error("Chromium exposed no page target");
		const socket = new SocketConstructor(target.webSocketDebuggerUrl);
		await new Promise<void>((resolve, reject) => {
			socket.addEventListener("open", resolve);
			socket.addEventListener("error", () => reject(new Error("the DevTools socket failed to open")));
		});
		const browser = new Browser(child, profile, socket);
		await browser.call("Page.enable");
		await browser.call("Runtime.enable");
		return browser;
	}

	/** One DevTools call. */
	call(method: string, params: object = {}): Promise<unknown> {
		const id = ++this.#nextId;
		return new Promise((resolve, reject) => {
			this.#pending.set(id, { resolve, reject });
			this.#socket.send(JSON.stringify({ id, method, params }));
		});
	}

	/** Evaluates `script` in the page and returns its JSON value. */
	async evaluate<T>(script: string): Promise<T> {
		const answer = (await this.call("Runtime.evaluate", {
			expression: script,
			returnByValue: true,
			awaitPromise: true,
		})) as { result: { value: T }; exceptionDetails?: unknown };
		if (answer.exceptionDetails !== undefined) {
			throw new Error(`the page script threw: ${JSON.stringify(answer.exceptionDetails)}`);
		}
		return answer.result.value;
	}

	/** Polls until `expression` is truthy; a timeout names the expectation and lists page errors. */
	async waitFor(expression: string, timeoutMs: number, what: string): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			try {
				if (await this.evaluate<boolean>(`Boolean(${expression})`)) return;
			} catch {
				// The page may still be navigating.
			}
			if (Date.now() > deadline) {
				const errors = this.#consoleErrors.length === 0 ? "none" : this.#consoleErrors.join("\n");
				throw new Error(`timed out waiting for ${what} (${expression}); page errors: ${errors}`);
			}
			await delay(50);
		}
	}

	/** Uses a plain viewport width; the shell's own media queries do the rest. */
	setViewport(width: number, height: number): Promise<unknown> {
		return this.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
	}

	/** Emulates the reduced-motion media feature. */
	setReducedMotion(reduce: boolean): Promise<unknown> {
		return this.call("Emulation.setEmulatedMedia", {
			features: [{ name: "prefers-reduced-motion", value: reduce ? "reduce" : "no-preference" }],
		});
	}

	/** Navigates and waits for the document to finish loading. */
	async open(url: string): Promise<void> {
		const result = (await this.call("Page.navigate", { url })) as { errorText?: string };
		if (result.errorText !== undefined) throw new Error(`Chromium could not load ${url}: ${result.errorText}`);
		await this.waitFor(`document.readyState === "complete"`, 30_000, `the document at ${url}`);
	}

	/** Types into the focused element. */
	insertText(text: string): Promise<unknown> {
		return this.call("Input.insertText", { text });
	}

	/** Presses a named key (Enter, Tab, Escape). */
	async press(key: "Enter" | "Tab" | "Escape"): Promise<void> {
		const code = { Enter: 13, Tab: 9, Escape: 27 }[key];
		await this.call("Input.dispatchKeyEvent", {
			type: "keyDown",
			key,
			code: key,
			windowsVirtualKeyCode: code,
			nativeVirtualKeyCode: code,
			// Enter must carry its text so the focused input runs the form's default action.
			...(key === "Enter" ? { text: "\r", unmodifiedText: "\r" } : {}),
		});
		await this.call("Input.dispatchKeyEvent", { type: "keyUp", key, code: key });
	}

	/** Console errors and uncaught exceptions collected from the page. */
	consoleErrors(): string[] {
		return [...this.#consoleErrors];
	}

	async close(): Promise<void> {
		await this.call("Browser.close").catch(() => {});
		this.#socket.close();
		const exited = (): boolean => this.#process.exitCode !== null || this.#process.signalCode !== null;
		try {
			await poll(exited, 10_000, "Chromium's exit");
		} catch {
			this.#process.kill("SIGTERM");
		}
		rmSync(this.#profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}

	#receive(message: CdpMessage): void {
		if (message.method === "Runtime.consoleAPICalled") {
			const params = message.params as { type?: string; args?: { value?: unknown }[] };
			if (params.type === "error") {
				this.#consoleErrors.push((params.args ?? []).map((arg) => String(arg.value)).join(" "));
			}
		}
		if (message.method === "Runtime.exceptionThrown") {
			const params = message.params as { exceptionDetails?: { exception?: { description?: string } } };
			this.#consoleErrors.push(`uncaught: ${params.exceptionDetails?.exception?.description ?? "unknown"}`);
		}
		if (message.id === undefined) return;
		const waiting = this.#pending.get(message.id);
		this.#pending.delete(message.id);
		if (waiting === undefined) return;
		if (message.error !== undefined) waiting.reject(new Error(message.error.message));
		else waiting.resolve(message.result);
	}
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function poll(check: () => boolean, timeoutMs: number, what: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await delay(50);
	}
}
