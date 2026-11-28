// Runs the real main thread worker and HTTP listener with a local Pi faux model.
import assert from "node:assert/strict";
import { appendFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getCurrentTools,
	InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import { defineTool, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { listenMainThread } from "../../src/main-thread/http.ts";
import { MainThread } from "../../src/main-thread/main-thread.ts";
import { openPiSession } from "../../src/main-thread/pi-session.ts";
import { markPersonaInitialized } from "../persona-support.ts";

const [, , dataDir, stop] = process.argv;
markPersonaInitialized(dataDir);
const streaming = stop === "stream" || stop === "stream-check";
const faux = fauxProvider(streaming ? { tokensPerSecond: 35, tokenSize: { min: 4, max: 4 } } : { tokensPerSecond: 0 });
const runtime = await ModelRuntime.create({
	credentials: new InMemoryCredentialStore(),
	modelsPath: null,
	modelsStorePath: join(dataDir, "model-cache.json"),
	refreshOnCreate: false,
});
runtime.registerNativeProvider(faux.provider);

let modelCalls = 0;
let compact: (() => Promise<unknown>) | undefined;
faux.appendResponses(
	Array.from({ length: 16 }, () => async (context) => {
		const n = ++modelCalls;
		const modelInput = JSON.stringify(context);
		assert.doesNotMatch(modelInput, /personal-assistant\.request-|first-request|second-request|third-request/);
		assert.deepEqual(
			getCurrentTools(context.messages).map(({ name }) => name),
			stop === "tool-wrote" ? ["record_effect"] : [],
		);
		if (n === 1 && stop === "model-running") await hold(stop);
		if (n === 1 && stop === "tool-wrote") return fauxAssistantMessage(fauxToolCall("record_effect", {}));
		if (streaming && n === 1) return fauxAssistantMessage("Partial reply. ".repeat(100));
		if (stop === "stream-check" && n === 2) await hold("second-running");
		if (stop === "compaction" && n === 3) return fauxAssistantMessage("A compact summary");
		if (stop === "error" && n === 1)
			return fauxAssistantMessage("", { stopReason: "error", errorMessage: "faux failure" });
		return fauxAssistantMessage(`Reply ${n}`);
	}),
);

const effect = defineTool({
	name: "record_effect",
	label: "Record effect",
	description: "Records a single effect in the test directory.",
	parameters: Type.Object({}),
	async execute() {
		appendFileSync(join(dataDir, "effects.log"), "effect\n");
		await hold("tool-wrote");
		return { content: [{ type: "text", text: "recorded" }], details: undefined };
	},
});

const thread = await MainThread.open({
	dataDir,
	onFatal(error) {
		console.error(error);
		process.exit(1);
	},
	async openSession(manager) {
		const toolOptions = stop === "tool-wrote" ? { customTools: [effect], tools: [effect.name] } : {};
		const session = await openPiSession(manager, { model: faux.getModel(), modelRuntime: runtime, ...toolOptions });
		assert.deepEqual(session.getActiveToolNames(), toolOptions.tools ?? []);
		session.setAutoRetryEnabled(false);
		session.setAutoCompactionEnabled(false);
		compact = () => session.compact();
		if (stop === "message-end") {
			session.subscribe((event) => {
				if (
					event.type === "message_end" &&
					event.message.role === "assistant" &&
					event.message.stopReason === "stop"
				) {
					// The SDK writes after this synchronous callback; async waiting would miss the boundary.
					writeSync(1, "paused message-end\n");
					Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
				}
			});
		}
		return session;
	},
	async checkpoint(stage, requestId) {
		if (
			stage === "before-start" &&
			requestId === "first-request" &&
			stop &&
			!streaming &&
			stop !== "compaction" &&
			stop !== "error"
		) {
			await hold("submissions");
		}
		if (stage === stop && requestId === "first-request") await hold(stage);
	},
});

const server = await listenMainThread(thread, 0);
const address = server.address();
assert(address && typeof address === "object");
console.log(`listening ${address.port}`);
thread.resume();

process.on("message", (message: unknown) => {
	if (message !== "compact") return;
	void compact?.()
		.then(() => console.log("compacted"))
		.catch((error: unknown) => {
			console.error(error);
			process.exit(1);
		});
});

function hold(stage: string): Promise<void> {
	return new Promise((resolve) => {
		process.once("message", () => resolve());
		console.log(`paused ${stage}`);
	});
}
