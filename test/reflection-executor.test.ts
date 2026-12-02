// Verifies the nightly reflection execution: isolated tools, guarded inference writes, quota and silent retries.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	InMemoryCredentialStore,
	type Message,
} from "@earendil-works/pi-ai";
import { ModelRuntime, type SessionManager } from "@earendil-works/pi-coding-agent";
import { MemoryStore } from "../src/main-thread/memory-store.ts";
import { openPiSession } from "../src/main-thread/pi-session.ts";
import { createReflectionExecutor, type ReflectionBatch } from "../src/main-thread/reflection-executor.ts";
import { ReflectionRunner } from "../src/main-thread/reflection-runner.ts";
import { reflectionToolName } from "../src/main-thread/reflection-tool.ts";

type Plan = (prompt: string, results: string[]) => ReturnType<typeof fauxAssistantMessage>;
type Capture = { tools?: readonly string[]; prompts: string[] };

const early = Date.parse("2026-11-30T03:31:00+08:00");
const batch = (messages: { at: number; text: string }[]): ReflectionBatch => ({
	messages: messages.map(({ at, text }, index) => ({ index: index + 1, at, text })),
	latestAt: messages.at(-1)?.at ?? null,
});

test("the schedule gate collects thread text, executes the model and advances the cursor", async (t) => {
	const dir = await temp(t);
	const store = new MemoryStore(dir, { timeZone: "Asia/Shanghai" });
	t.after(() => store.close());
	const first = early - 5 * 60_000;
	const second = early - 2 * 60_000;
	await writeSession(dir, [
		{ role: "user", text: "最近先写清单再开始工作", at: first },
		{ role: "assistant", text: "助理回复不应进入复盘证据", at: first + 30_000 },
		{ role: "user", text: "每天先写清单让我更专注", at: second },
	]);
	const capture: Capture = { prompts: [] };
	const plan: Plan = (_prompt, results) =>
		results.length === 0
			? fauxAssistantMessage(
					fauxToolCall(reflectionToolName, {
						operation: { kind: "add" },
						text: "我可能习惯先写清单再开始工作",
						basis: { messages: [1, 2], entries: [] },
					}),
				)
			: fauxAssistantMessage("done");
	const runner = new ReflectionRunner({
		dataDir: dir,
		memory: () => store,
		timeZone: "Asia/Shanghai",
		now: () => early,
		execute: createReflectionExecutor({
			dataDir: dir,
			memory: () => store,
			models: () => undefined,
			timeZone: "Asia/Shanghai",
			now: () => early,
			retryDelayMs: 1,
			openSession: fakeSession(dir, plan, capture),
		}),
	});

	await runner.tick();
	assert.equal(store.reflection().lastStatus, "succeeded");
	assert.equal(store.reflection().lastAddedCount, 1);
	assert.equal(store.reflectionCursor(), second);
	assert.match(capture.prompts[0], /最近先写清单再开始工作/);
	assert.match(capture.prompts[0], /每天先写清单让我更专注/);
	assert.doesNotMatch(capture.prompts[0], /助理回复不应进入复盘证据/);
	assert.equal(store.snapshot().entries.at(-1)?.kind, "inference");

	// The same local day never runs the model twice.
	const turns = capture.prompts.length;
	await runner.tick();
	assert.equal(capture.prompts.length, turns);
});

test("nightly reflection writes an evidence-backed inference with only its own tool", async (t) => {
	const dir = await temp(t);
	const store = new MemoryStore(dir);
	t.after(() => store.close());
	store.apply({ kind: "add" }, "statement", "周末常去公园跑步", { kind: "requested" }, "主会话");
	const capture: Capture = { prompts: [] };
	const plan: Plan = (_prompt, results) =>
		results.length === 0
			? fauxAssistantMessage(
					fauxToolCall(reflectionToolName, {
						operation: { kind: "add" },
						text: "我可能习惯周末晨跑",
						basis: { messages: [1, 2], entries: [] },
					}),
				)
			: fauxAssistantMessage("done");
	const execute = createReflectionExecutor({
		dataDir: dir,
		memory: () => store,
		models: () => undefined,
		timeZone: "Asia/Shanghai",
		now: () => early,
		retryDelayMs: 1,
		openSession: fakeSession(dir, plan, capture),
	});
	const result = await execute(
		batch([
			{ at: early - 2 * 60_000, text: "最近每个周末我都去公园跑步" },
			{ at: early - 60_000, text: "周末早上跑完步一整天都很清醒" },
		]),
	);

	assert.deepEqual(result, { added: 1, updated: 0 });
	assert.deepEqual(capture.tools, [reflectionToolName]);
	assert.match(capture.prompts[0], /最近每个周末我都去公园跑步/);
	assert.match(capture.prompts[0], /周末常去公园跑步/);
	assert.match(capture.prompts[0], /单次最多新增 5 条/);
	assert.doesNotMatch(capture.prompts[0], /web_search|export_file|manage_scheduled_jobs|query_goals/);
	const snapshot = store.snapshot();
	assert.deepEqual(
		snapshot.entries.map(({ text, kind }) => ({ text, kind })),
		[
			{ text: "周末常去公园跑步", kind: "statement" },
			{ text: "我可能习惯周末晨跑", kind: "inference" },
		],
	);
	assert.equal(snapshot.changes[0].kind, "infer");
	// The reflection session never touches a chat transcript.
	assert.equal(existsSync(join(dir, "main.jsonl")), false);
});

test("nightly reflection rejects statement edits, weak evidence, inference evidence and credentials", async (t) => {
	const dir = await temp(t);
	const store = new MemoryStore(dir);
	t.after(() => store.close());
	store.apply({ kind: "add" }, "statement", "我习惯用纸笔做周计划", { kind: "requested" }, "主会话");
	store.applyInference(
		{ kind: "add" },
		"我可能偏好嘈杂环境",
		{
			kind: "automatic",
			messages: [early - 120_000, early - 60_000],
			entries: [],
		},
		"夜间复盘",
	);
	const evidence = batch([
		{ at: early - 120_000, text: "我这两年一直用纸笔写周计划" },
		{ at: early - 60_000, text: "计划还是写在纸上更安心" },
	]);
	const receipts: string[] = [];
	const capture: Capture = { prompts: [] };
	const plan: Plan = (_prompt, results) => {
		if (results.length > 0) {
			receipts.push(...results);
			return fauxAssistantMessage("done");
		}
		return fauxAssistantMessage([
			fauxToolCall(reflectionToolName, {
				operation: { kind: "update", ref: "e1" },
				text: "我习惯用纸笔做周计划",
				basis: { messages: [1, 2], entries: [] },
			}),
			fauxToolCall(reflectionToolName, {
				operation: { kind: "add" },
				text: "我可能喜欢雨天",
				basis: { messages: [1], entries: [] },
			}),
			fauxToolCall(reflectionToolName, {
				operation: { kind: "add" },
				text: "我可能喜欢安静",
				basis: { messages: [1, 2], entries: ["e2"] },
			}),
			fauxToolCall(reflectionToolName, {
				operation: { kind: "add" },
				text: "我的密码是 nightly-secret-xyz",
				basis: { messages: [1, 2], entries: [] },
			}),
		]);
	};
	const execute = createReflectionExecutor({
		dataDir: dir,
		memory: () => store,
		models: () => undefined,
		timeZone: "Asia/Shanghai",
		now: () => early,
		retryDelayMs: 1,
		openSession: fakeSession(dir, plan, capture),
	});

	assert.deepEqual(await execute(evidence), { added: 0, updated: 0 });
	const joined = receipts.join("\n");
	assert.match(joined, /"code":"not_inference"/);
	assert.match(joined, /"code":"insufficient_evidence"/);
	assert.match(joined, /"code":"inference_evidence"/);
	assert.match(joined, /"code":"credential"/);
	assert.doesNotMatch(store.markdown(), /夜间记忆|雨天|安静|nightly-secret/);
	assert.match(store.markdown(), /我习惯用纸笔做周计划/);
});

test("nightly reflection caps one run at five new inferences", async (t) => {
	const dir = await temp(t);
	const store = new MemoryStore(dir);
	t.after(() => store.close());
	const receipts: string[] = [];
	const capture: Capture = { prompts: [] };
	const plan: Plan = (_prompt, results) => {
		if (results.length > 0) {
			receipts.push(...results);
			return fauxAssistantMessage("done");
		}
		return fauxAssistantMessage(
			Array.from({ length: 6 }, (_value, index) =>
				fauxToolCall(reflectionToolName, {
					operation: { kind: "add" },
					text: `我可能有第 ${index + 1} 种稳定习惯`,
					basis: { messages: [1, 2], entries: [] },
				}),
			),
		);
	};
	const execute = createReflectionExecutor({
		dataDir: dir,
		memory: () => store,
		models: () => undefined,
		timeZone: "Asia/Shanghai",
		now: () => early,
		retryDelayMs: 1,
		openSession: fakeSession(dir, plan, capture),
	});
	const result = await execute(
		batch([
			{ at: early - 120_000, text: "习惯一：早上写清单" },
			{ at: early - 60_000, text: "习惯二：睡前复盘" },
		]),
	);

	assert.deepEqual(result, { added: 5, updated: 0 });
	assert.equal(store.snapshot().entries.length, 5);
	assert.doesNotMatch(store.markdown(), /第 6 种稳定习惯/);
	assert.match(receipts.join("\n"), /"code":"quota_exhausted"/);
});

test("nightly reflection pauses additions while the list needs review", async (t) => {
	const dir = await temp(t);
	const store = new MemoryStore(dir);
	t.after(() => store.close());
	store.apply({ kind: "add" }, "statement", "很长的背景".repeat(900), { kind: "requested" }, "主会话");
	const receipts: string[] = [];
	const capture: Capture = { prompts: [] };
	const plan: Plan = (_prompt, results) => {
		if (results.length > 0) {
			receipts.push(...results);
			return fauxAssistantMessage("done");
		}
		return fauxAssistantMessage(
			fauxToolCall(reflectionToolName, {
				operation: { kind: "add" },
				text: "我可能在早上效率更高",
				basis: { messages: [1, 2], entries: [] },
			}),
		);
	};
	const execute = createReflectionExecutor({
		dataDir: dir,
		memory: () => store,
		models: () => undefined,
		timeZone: "Asia/Shanghai",
		now: () => early,
		retryDelayMs: 1,
		openSession: fakeSession(dir, plan, capture),
	});
	const result = await execute(
		batch([
			{ at: early - 120_000, text: "早上写代码最顺" },
			{ at: early - 60_000, text: "下午就容易分心" },
		]),
	);

	assert.deepEqual(result, { added: 0, updated: 0 });
	assert.match(receipts.join("\n"), /"code":"needs_review"/);
	assert.doesNotMatch(store.markdown(), /早上效率更高/);
});

test("nightly reflection retries once inside the window and then succeeds", async (t) => {
	const dir = await temp(t);
	const store = new MemoryStore(dir);
	t.after(() => store.close());
	const capture: Capture = { prompts: [] };
	const plan: Plan = (_prompt, results) =>
		results.length === 0
			? fauxAssistantMessage(
					fauxToolCall(reflectionToolName, {
						operation: { kind: "add" },
						text: "我可能习惯周末晨跑",
						basis: { messages: [1, 2], entries: [] },
					}),
				)
			: fauxAssistantMessage("done");
	const inner = fakeSession(dir, plan, capture);
	let attempts = 0;
	const execute = createReflectionExecutor({
		dataDir: dir,
		memory: () => store,
		models: () => undefined,
		timeZone: "Asia/Shanghai",
		now: () => early,
		retryDelayMs: 1,
		openSession: async (manager, options) => {
			attempts++;
			if (attempts === 1) throw new Error("fetch failed: ETIMEDOUT");
			return inner(manager, options);
		},
	});
	const result = await execute(
		batch([
			{ at: early - 120_000, text: "周末又去公园跑步了" },
			{ at: early - 60_000, text: "连续几个周末都在晨跑" },
		]),
	);

	assert.equal(attempts, 2);
	assert.deepEqual(result, { added: 1, updated: 0 });
});

test("nightly reflection records a sanitized failure without retrying after the window", async (t) => {
	const dir = await temp(t);
	const store = new MemoryStore(dir);
	t.after(() => store.close());
	const late = Date.parse("2026-11-30T07:26:00+08:00");
	let attempts = 0;
	const execute = createReflectionExecutor({
		dataDir: dir,
		memory: () => store,
		models: () => undefined,
		timeZone: "Asia/Shanghai",
		now: () => late,
		retryDelayMs: 5 * 60_000,
		openSession: async () => {
			attempts++;
			throw new Error("401 Unauthorized invalid_api_key sk-secret-do-not-leak");
		},
	});
	await assert.rejects(execute(batch([{ at: late - 60_000, text: "随便一条用户原文" }])), /模型凭据无效/);

	assert.equal(attempts, 1);
	const reflection = store.reflection();
	assert.equal(reflection.lastStatus, "failed");
	assert.equal(reflection.lastAddedCount, 0);
	assert.equal(reflection.lastUpdatedCount, 0);
	assert.match(reflection.lastErrorSummary ?? "", /模型凭据无效/);
	assert.doesNotMatch(reflection.lastErrorSummary ?? "", /sk-secret|401|invalid_api_key/);
	assert.equal(store.snapshot().entries.length, 0);
});

test("nightly reflection records a failure after both attempts fail", async (t) => {
	const dir = await temp(t);
	const store = new MemoryStore(dir);
	t.after(() => store.close());
	let attempts = 0;
	const execute = createReflectionExecutor({
		dataDir: dir,
		memory: () => store,
		models: () => undefined,
		timeZone: "Asia/Shanghai",
		now: () => early,
		retryDelayMs: 1,
		openSession: async () => {
			attempts++;
			throw new Error("fetch failed: ETIMEDOUT /internal/secret/path");
		},
	});
	await assert.rejects(execute(batch([{ at: early - 60_000, text: "随便一条用户原文" }])), /连接超时|网络中断/);

	assert.equal(attempts, 2);
	const reflection = store.reflection();
	assert.equal(reflection.lastStatus, "failed");
	assert.match(reflection.lastErrorSummary ?? "", /连接超时|网络中断/);
	assert.doesNotMatch(reflection.lastErrorSummary ?? "", /internal\/secret/);
});

function fakeSession(dataDir: string, plan: Plan, capture: Capture) {
	return async (manager: SessionManager, options: Parameters<typeof openPiSession>[1]) => {
		const faux = fauxProvider({ tokensPerSecond: 0 });
		const runtime = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsPath: null,
			modelsStorePath: join(dataDir, "model-cache.json"),
			refreshOnCreate: false,
		});
		runtime.registerNativeProvider(faux.provider);
		capture.tools = options?.tools;
		faux.appendResponses(
			Array.from({ length: 16 }, () => ({ messages }: { messages: Message[] }) => {
				const userIndex = messages.findLastIndex((message) => message.role === "user");
				const user = messages[userIndex];
				assert(user?.role === "user");
				const prompt =
					typeof user.content === "string"
						? user.content
						: user.content
								.filter((part) => part.type === "text")
								.map((part) => part.text)
								.join("\n");
				const results = messages
					.slice(userIndex + 1)
					.filter((message) => message.role === "toolResult")
					.map((message) => message.content.map((part) => (part.type === "text" ? part.text : "")).join(""));
				capture.prompts.push(prompt);
				return plan(prompt, results);
			}),
		);
		return openPiSession(manager, { ...options, model: faux.getModel(), modelRuntime: runtime });
	};
}

async function writeSession(
	dir: string,
	entries: { role: "user" | "assistant"; text: string; at: number }[],
): Promise<void> {
	await writeFile(
		join(dir, "main.jsonl"),
		`${entries
			.map(({ role, text, at }, index) =>
				JSON.stringify({
					type: "message",
					id: `${role}-${index}`,
					parentId: null,
					timestamp: new Date(at).toISOString(),
					message:
						role === "user"
							? { role, content: text, timestamp: at }
							: { role, content: [{ type: "text", text }], stopReason: "stop", timestamp: at },
				}),
			)
			.join("\n")}\n`,
	);
}

async function temp(t: TestContext): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "assistant-reflection-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}
