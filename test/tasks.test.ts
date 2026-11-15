// Tasks: the seeded build task, step advancement from a build message and persistence across a restart.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import type { State, Task } from "../src/state/types.ts";
import {
	createTestDir,
	getState,
	openEvents,
	postJson,
	startGateway,
	startTestServer,
	waitForState,
} from "./helpers.ts";

function mainThreadId(state: State): string {
	const main = state.threads.find((thread) => thread.kind === "main");
	assert.ok(main);
	return main.id;
}

function buildTask(state: State): Task {
	const task = state.tasks.find((candidate) => candidate.title === "构建失败排查");
	assert.ok(task, "the seeded build task exists");
	return task;
}

test("the main thread has a running build task with four ordered steps", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const state = await getState(server.url);
	assert.equal(state.tasks.length, 1);
	const task = buildTask(state);
	assert.equal(task.threadId, mainThreadId(state));
	assert.equal(task.status, "running");
	assert.ok(task.workerLabel.length > 0);
	assert.deepEqual(
		task.steps.map((step) => step.title),
		["复现构建失败", "定位 lockfile 不同步", "重新生成并验证", "等待确认后推送"],
	);
	assert.deepEqual(
		task.steps.map((step) => step.state),
		["done", "done", "running", "pending"],
	);
});

test("a build message advances one step, streams task.updated and persists across a restart", async (t) => {
	const dataDir = await createTestDir();
	t.after(() => rm(dataDir, { recursive: true, force: true }));

	const first = await startGateway(dataDir);
	t.after(() => first.close());
	const stream = await openEvents(first.url);
	t.after(() => stream.close());
	const snapshot = await stream.next();
	assert.equal(snapshot.type, "snapshot");
	if (snapshot.type !== "snapshot") return;

	const response = await postJson(first.url, "/api/messages", { text: "构建失败了，帮我看下" });
	assert.equal(response.status, 201);

	const userMessage = await stream.nextOfType("message.created");
	assert.equal(userMessage.message.role, "user");
	const update = await stream.nextOfType("task.updated");
	assert.deepEqual(
		update.task.steps.map((step) => step.state),
		["done", "done", "done", "pending"],
		"the last step waits for the approval",
	);
	assert.equal(update.task.status, "running");

	const assistantMessage = await stream.nextOfType("message.created");
	assert.equal(assistantMessage.message.role, "assistant");
	assert.match(assistantMessage.message.text, /构建排查有进展/);

	await first.close();
	const second = await startGateway(dataDir);
	t.after(() => second.close());
	const state = await getState(second.url);
	assert.deepEqual(
		buildTask(state).steps.map((step) => step.state),
		["done", "done", "done", "pending"],
	);
});

test("a message without build context does not update the task", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const stream = await openEvents(server.url);
	t.after(() => stream.close());
	await stream.next();

	await postJson(server.url, "/api/messages", { text: "普通消息，和任务无关" });
	const events = [];
	while (true) {
		const event = await stream.next();
		events.push(event);
		if (event.type === "message.created" && event.message.role === "assistant") break;
	}
	assert.equal(
		events.some((event) => event.type === "task.updated"),
		false,
	);
	assert.deepEqual(
		buildTask(await getState(server.url)).steps.map((step) => step.state),
		["done", "done", "running", "pending"],
	);
});

test("two connections receive the same task update", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const first = await openEvents(server.url);
	const second = await openEvents(server.url);
	t.after(() => {
		first.close();
		second.close();
	});
	await first.next();
	await second.next();

	await postJson(server.url, "/api/messages", { text: "构建又失败了" });
	const firstUpdate = await first.nextOfType("task.updated");
	const secondUpdate = await second.nextOfType("task.updated");
	assert.deepEqual(firstUpdate.task, secondUpdate.task);
});

test("a second build message does not invent another task update", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	await postJson(server.url, "/api/messages", { text: "构建失败了" });
	await waitForState(server.url, (current) =>
		buildTask(current).steps.every((step, index) => step.state === (index < 3 ? "done" : "pending")),
	);

	const stream = await openEvents(server.url);
	t.after(() => stream.close());
	await stream.next();
	await postJson(server.url, "/api/messages", { text: "再跑一次构建" });
	const events = [];
	while (true) {
		const event = await stream.next();
		events.push(event);
		if (event.type === "message.created" && event.message.role === "assistant") break;
	}
	assert.equal(
		events.some((event) => event.type === "task.updated"),
		false,
	);
});
