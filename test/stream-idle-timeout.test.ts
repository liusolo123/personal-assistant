import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxThinking,
	fauxToolCall,
	InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import { defineTool, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type MainEvent, MainThread } from "../src/main-thread/main-thread.ts";
import { openPiSession } from "../src/main-thread/pi-session.ts";

async function openHarness(
	t: test.TestContext,
	streamIdleTimeoutMs: number,
	responses: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0],
	toolDelayMs = 0,
) {
	const dir = mkdtempSync(join(tmpdir(), "assistant-stream-idle-"));
	const faux = fauxProvider({ tokensPerSecond: 0 });
	faux.setResponses(responses);
	const slowTool = defineTool({
		name: "slow_probe",
		label: "Slow probe",
		description: "Waits briefly then returns ok",
		parameters: Type.Object({}),
		async execute(_id, _args, signal) {
			if (toolDelayMs > 0) {
				await new Promise<void>((resolve, reject) => {
					const timer = setTimeout(resolve, toolDelayMs);
					signal?.addEventListener(
						"abort",
						() => {
							clearTimeout(timer);
							reject(new Error("tool aborted"));
						},
						{ once: true },
					);
				});
			}
			return { content: [{ type: "text", text: "probe-ok" }], details: undefined };
		},
	});
	const thread = await MainThread.open({
		dataDir: dir,
		streamIdleTimeoutMs,
		onFatal(error) {
			throw error;
		},
		async openSession(manager) {
			const runtime = await ModelRuntime.create({
				credentials: new InMemoryCredentialStore(),
				modelsPath: null,
				modelsStorePath: join(dir, "model-cache.json"),
				refreshOnCreate: false,
			});
			runtime.registerNativeProvider(faux.provider);
			const session = await openPiSession(manager, {
				model: faux.getModel(),
				modelRuntime: runtime,
				customTools: [slowTool],
				tools: [slowTool.name],
			});
			session.setAutoRetryEnabled(false);
			session.setAutoCompactionEnabled(false);
			return session;
		},
	});
	t.after(async () => {
		await thread.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return { thread, faux };
}

function waitForStatus(thread: MainThread, requestId: string, targets: readonly string[]): Promise<MainEvent> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			unsubscribe();
			reject(new Error(`timed out waiting for ${requestId} to reach ${targets.join("/")}`));
		}, 10_000);
		const unsubscribe = thread.subscribe((event) => {
			if (event.type === "request" && event.data.requestId === requestId && targets.includes(event.data.status)) {
				clearTimeout(timer);
				unsubscribe();
				resolve(event);
			}
		});
	});
}

test("aborts a stalled post-tool model stream as timeout and keeps the queue healthy", async (t) => {
	const { thread } = await openHarness(t, 150, [
		() => fauxAssistantMessage(fauxToolCall("slow_probe", {})),
		async (_context, options) =>
			new Promise((_resolve, reject) => {
				options?.signal?.addEventListener("abort", () => reject(new Error("aborted by idle watchdog")), {
					once: true,
				});
			}),
		() => fauxAssistantMessage("recovered after timeout"),
	]);

	const stalledDone = waitForStatus(thread, "req-stalled", ["completed", "failed", "interrupted"]);
	thread.accept("req-stalled", "run probe then stall");
	const stalledEvent = await stalledDone;
	assert.equal(stalledEvent.type, "request");
	assert.equal(stalledEvent.data.status, "failed");
	assert.equal(stalledEvent.data.errorCode, "timeout");

	const nextDone = waitForStatus(thread, "req-next", ["completed", "failed", "interrupted"]);
	thread.accept("req-next", "follow up");
	const nextEvent = await nextDone;
	assert.equal(nextEvent.type, "request");
	assert.equal(nextEvent.data.status, "completed");
	assert.equal(nextEvent.data.replies.at(-1)?.text, "recovered after timeout");
});

test("pauses stream idle timer while tools execute so slow tools are not aborted", async (t) => {
	const { thread } = await openHarness(
		t,
		150,
		[() => fauxAssistantMessage(fauxToolCall("slow_probe", {})), () => fauxAssistantMessage("slow tool succeeded")],
		300,
	);

	const done = waitForStatus(thread, "req-slow-tool", ["completed", "failed", "interrupted"]);
	thread.accept("req-slow-tool", "run slow tool");
	const event = await done;
	assert.equal(event.type, "request");
	assert.equal(event.data.status, "completed");
	assert.equal(event.data.replies.at(-1)?.text, "slow tool succeeded");
});

test("publishes thinking activity during reasoning deltas and clears it for reply text", async (t) => {
	const { thread } = await openHarness(t, 5_000, [
		() => fauxAssistantMessage([fauxThinking("仔细分析一下这个问题"), fauxText("最终结论")]),
	]);

	const activities: (string | null)[] = [];
	const unsubscribe = thread.subscribe((event) => {
		if (event.type === "activity") activities.push(event.data.label);
	});
	t.after(unsubscribe);

	const done = waitForStatus(thread, "req-thinking", ["completed", "failed", "interrupted"]);
	thread.accept("req-thinking", "think first");
	const event = await done;
	assert.equal(event.type, "request");
	assert.equal(event.data.status, "completed");
	assert.equal(event.data.replies.at(-1)?.text, "最终结论");
	assert(activities.includes("正在思考"), `expected 正在思考 in ${JSON.stringify(activities)}`);
	assert.equal(activities.at(-1), null);
});
