// Covers the nightly reflection schedule gate, cross-thread collection and skip states before model execution.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { sectionedMemory } from "../src/main-thread/memory-markdown.ts";
import { MemoryStore } from "../src/main-thread/memory-store.ts";
import { parseOnceRunAt } from "../src/main-thread/proactive-schedule.ts";
import { collectReflectionMessages, type ReflectionBatch } from "../src/main-thread/reflection-collector.ts";
import { ReflectionRunner } from "../src/main-thread/reflection-runner.ts";
import { ThreadDirectory } from "../src/main-thread/thread-directory.ts";
import { markPersonaInitialized } from "./persona-support.ts";

const timeZone = "Asia/Shanghai";
const day = 24 * 60 * 60 * 1000;
const at = (local: string) => parseOnceRunAt(local, timeZone) as number;

let nextId = 0;

function userEntry(text: string, timestamp: number, id = `user-${++nextId}`) {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: new Date(timestamp).toISOString(),
		message: { role: "user", content: text, timestamp },
	};
}

function assistantEntry(text: string, timestamp: number) {
	return {
		type: "message",
		id: `assistant-${++nextId}`,
		parentId: null,
		timestamp: new Date(timestamp).toISOString(),
		message: {
			role: "assistant",
			content: [{ type: "text", text }],
			stopReason: "stop",
			timestamp,
		},
	};
}

function hiddenInput(targetId: string) {
	return { type: "context_edit", id: `edit-${++nextId}`, parentId: null, targetId, replacement: null };
}

async function sessionPath(dataDir: string, threadId: string) {
	return threadId === "main" ? join(dataDir, "main.jsonl") : join(dataDir, "threads", threadId, "main.jsonl");
}

async function writeSession(dataDir: string, threadId: string, entries: object[]) {
	const path = await sessionPath(dataDir, threadId);
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
}

async function appendSession(dataDir: string, threadId: string, entries: object[]) {
	const path = await sessionPath(dataDir, threadId);
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, { flag: "a" });
}

async function temp(t: { after: (fn: () => Promise<void>) => void }) {
	const dir = await mkdtemp(join(tmpdir(), "assistant-reflection-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

function fakeSession(manager: SessionManager): AgentSession {
	const listeners = new Set<(event: unknown) => void>();
	const emit = (event: unknown) => {
		for (const listener of listeners) listener(event);
	};
	return {
		model: { name: "fake-model", input: ["text"] },
		thinkingLevel: "off",
		autoCompactionEnabled: false,
		agent: { transformContext: undefined },
		setAutoCompactionEnabled() {},
		setAutoRetryEnabled() {},
		setModel: async () => {},
		setThinkingLevel() {},
		clearQueue() {},
		steer: async () => "ignored",
		abort: async () => {},
		dispose() {},
		subscribe(listener: (event: unknown) => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		async prompt(text: string) {
			emit({ type: "agent_start" });
			manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
			emit({ type: "agent_end" });
		},
	} as unknown as AgentSession;
}

test("collects only recent visible user text across main, active and archived threads", async (t) => {
	const dir = await temp(t);
	const now = at("2026-12-01T03:30");
	const recent = now - 60_000;
	const forgottenAt = now - 2 * 60 * 60 * 1000;
	const hiddenId = "hidden-input";
	await writeSession(dir, "main", [
		userEntry("二十天前的旧话", now - 20 * day),
		userEntry("忘记时间之前的话", forgottenAt - 1_000),
		userEntry("忘记时间之后的主会话", forgottenAt + 1_000),
		assistantEntry("助理回复不应被采集", forgottenAt + 2_000),
		{
			type: "message",
			id: "tool-result",
			parentId: null,
			timestamp: new Date(forgottenAt + 2_500).toISOString(),
			message: {
				role: "toolResult",
				toolName: "read_web_page",
				content: [{ type: "text", text: "网页正文不应被采集" }],
				timestamp: forgottenAt + 2_500,
			},
		},
		{
			type: "custom_message",
			id: "proactive-reply",
			parentId: null,
			customType: "personal-assistant.proactive-reply",
			content: "定时汇报不应被采集",
			display: true,
			timestamp: new Date(forgottenAt + 2_700).toISOString(),
		},
		hiddenInput(hiddenId),
		userEntry("隐藏的展示输入", forgottenAt + 3_000, hiddenId),
	]);
	await writeSession(dir, "active-thread", [userEntry("活跃旁聊内容", recent)]);
	await writeSession(dir, "archived-thread", [userEntry("已归档旁聊内容", recent + 1)]);

	const batch = await collectReflectionMessages({ dataDir: dir, now, after: forgottenAt });
	assert.deepEqual(
		batch.messages.map(({ index, threadId, text }) => [index, threadId, text]),
		[
			[1, "main", "忘记时间之后的主会话"],
			[2, "active-thread", "活跃旁聊内容"],
			[3, "archived-thread", "已归档旁聊内容"],
		],
	);
	assert.equal(batch.latestAt, recent + 1);
});

test("keeps the newest two hundred messages, numbers them oldest first and truncates long text", async (t) => {
	const dir = await temp(t);
	const now = at("2026-12-01T03:30");
	const entries = Array.from({ length: 250 }, (_, index) =>
		userEntry(`第 ${index} 条消息`, now - (250 - index) * 60_000),
	);
	const long = "长".repeat(600);
	entries.push(userEntry(long, now - 30 * 60_000));
	await writeSession(dir, "main", entries);

	const batch = await collectReflectionMessages({ dataDir: dir, now });
	assert.equal(batch.messages.length, 200);
	assert.deepEqual(
		batch.messages.map(({ index }) => index),
		Array.from({ length: 200 }, (_, index) => index + 1),
	);
	for (let index = 1; index < batch.messages.length; index++)
		assert(batch.messages[index - 1].at <= batch.messages[index].at);
	assert.equal(batch.messages[0].text, "第 51 条消息");
	const clipped = batch.messages.find(({ text }) => text.startsWith("长"));
	assert(clipped);
	assert(clipped.text.endsWith("…（已截断）"));
	assert.equal(Array.from(clipped.text.slice(0, -6)).length, 500);
	assert.equal(batch.latestAt, now - 60_000);
});

test("runs inside the nightly window once per day and only advances the cursor after success", async (t) => {
	const dir = await temp(t);
	let now = at("2026-12-01T03:29");
	const store = new MemoryStore(dir, { timeZone });
	t.after(() => store.close());
	const batches: ReflectionBatch[] = [];
	const runner = new ReflectionRunner({
		dataDir: dir,
		memory: () => store,
		timeZone,
		now: () => now,
		execute: async (batch) => {
			batches.push(batch);
			return { added: 2, updated: 1 };
		},
	});

	await runner.tick();
	assert.equal(store.reflection().lastRunAt, null);

	now = at("2026-12-01T03:30");
	await runner.tick();
	assert.equal(store.reflection().lastStatus, "skipped_no_new_messages");
	assert.equal(store.reflectionLastRunDate(), "2026-12-01");
	assert.equal(store.reflectionCursor(), null);
	assert.equal(batches.length, 0);

	now = at("2026-12-01T04:00");
	await writeSession(dir, "main", [userEntry("今天新说的话", at("2026-12-01T03:45"))]);
	await runner.tick();
	assert.equal(batches.length, 0);
	assert.equal(store.reflection().lastStatus, "skipped_no_new_messages");

	now = at("2026-12-02T07:20");
	const newMessageAt = at("2026-12-02T07:10");
	await appendSession(dir, "main", [userEntry("第二天的新话", newMessageAt)]);
	await runner.tick();
	assert.equal(batches.length, 1);
	assert.deepEqual(
		batches[0].messages.map(({ text }) => text),
		["今天新说的话", "第二天的新话"],
	);
	assert.equal(store.reflection().lastStatus, "succeeded");
	assert.equal(store.reflection().lastAddedCount, 2);
	assert.equal(store.reflection().lastUpdatedCount, 1);
	assert.equal(store.reflectionCursor(), newMessageAt);

	now = at("2026-12-02T07:25");
	await runner.tick();
	assert.equal(batches.length, 1);

	now = at("2026-12-03T07:35");
	await runner.tick();
	assert.equal(batches.length, 1);
	assert.equal(store.reflectionLastRunDate(), "2026-12-02");
});

test("records disabled and needs-review skips without collecting or calling the model", async (t) => {
	const dir = await temp(t);
	const now = at("2026-12-01T03:30");
	const store = new MemoryStore(dir, { timeZone });
	t.after(() => store.close());
	await writeSession(dir, "main", [userEntry("今晚应当被跳过", at("2026-12-01T03:20"))]);
	let calls = 0;
	const runner = new ReflectionRunner({
		dataDir: dir,
		memory: () => store,
		timeZone,
		now: () => now,
		execute: async () => {
			calls++;
			return { added: 0, updated: 0 };
		},
	});

	store.setReflectionEnabled(false);
	await runner.tick();
	assert.equal(store.reflection().lastStatus, "skipped_disabled");
	assert.equal(store.reflectionCursor(), null);
	assert.equal(calls, 0);

	store.setReflectionEnabled(true);
	await runner.tick();
	assert.equal(store.reflection().lastStatus, "succeeded");
	assert.equal(calls, 1);

	const second = await temp(t);
	const large = new MemoryStore(second, { timeZone });
	t.after(() => large.close());
	const snapshot = large.snapshot();
	large.save(
		snapshot.version,
		sectionedMemory(
			Array.from({ length: 95 }, (_, index) => `- 工作清单 ${index}：每周复核事项、计划与进度。`).join("\n"),
			"",
		),
	);
	await writeSession(second, "main", [userEntry("需要整理时也要跳过", at("2026-12-01T03:20"))]);
	let secondCalls = 0;
	const blocked = new ReflectionRunner({
		dataDir: second,
		memory: () => large,
		timeZone,
		now: () => now,
		execute: async () => {
			secondCalls++;
			return { added: 0, updated: 0 };
		},
	});
	await blocked.tick();
	assert.equal(large.reflection().lastStatus, "skipped_needs_review");
	assert.equal(large.reflectionCursor(), null);
	assert.equal(secondCalls, 0);
});

test("ThreadDirectory wires the gate to the account memory and executor", async (t) => {
	const dir = await temp(t);
	markPersonaInitialized(dir);
	const now = at("2026-12-01T03:30");
	const calls: ReflectionBatch[] = [];
	const directory = await ThreadDirectory.open({
		dataDir: dir,
		timeZone,
		now: () => now,
		onFatal: (error) => {
			throw error;
		},
		openSession: async (manager) => fakeSession(manager),
		reflection: {
			disableAutoStart: true,
			execute: async (batch) => {
				calls.push(batch);
				return { added: 1, updated: 0 };
			},
		},
	});
	t.after(() => directory.close());
	const messageAt = at("2026-12-01T03:20");
	await writeSession(dir, "main", [userEntry("目录级调度采集", messageAt)]);
	await directory.reflectionRunner?.tick();
	assert.equal(directory.memory?.reflection().lastStatus, "succeeded");
	assert.equal(directory.memory?.reflectionCursor(), messageAt);
	assert.equal(calls[0]?.messages[0]?.text, "目录级调度采集");
});
