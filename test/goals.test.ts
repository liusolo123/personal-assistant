// Goals: one goal per thread, progress advances on a sport message, updates stream and survive a restart.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import type { Goal } from "../src/state/types.ts";
import {
	createTestDir,
	getState,
	openEvents,
	postJson,
	startGateway,
	startTestServer,
	waitForState,
} from "./helpers.ts";

function sportThreadId(state: Awaited<ReturnType<typeof getState>>): string {
	const sport = state.threads.find((thread) => thread.kind === "side" && thread.title === "运动");
	assert.ok(sport);
	return sport.id;
}

function goalOf(goals: Goal[], threadId: string): Goal {
	const goal = goals.find((candidate) => candidate.threadId === threadId);
	assert.ok(goal, "the thread has a goal");
	return goal;
}

test("the sport thread has a goal and the main thread does not", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const state = await getState(server.url);
	const sport = sportThreadId(state);
	const main = state.threads.find((thread) => thread.kind === "main");
	assert.ok(main);
	assert.equal(state.goals.length, 1);

	const goal = goalOf(state.goals, sport);
	assert.equal(goal.title, "运动");
	assert.equal(goal.weekLabel, "第 6 周");
	assert.equal(goal.progress, 68);
	assert.ok(goal.nextCheck.includes("周三 20:00"));
	assert.ok(goal.plan.length > 0);
	assert.equal(
		state.goals.some((candidate) => candidate.threadId === main.id),
		false,
	);
});

test("a sport message advances the goal, streams goal.updated and persists across a restart", async (t) => {
	const dataDir = await createTestDir();
	t.after(() => rm(dataDir, { recursive: true, force: true }));

	const first = await startGateway(dataDir);
	t.after(() => first.close());
	const stream = await openEvents(first.url);
	t.after(() => stream.close());
	const snapshot = await stream.next();
	assert.equal(snapshot.type, "snapshot");
	if (snapshot.type !== "snapshot") return;
	const sport = sportThreadId(snapshot.state);
	assert.equal(goalOf(snapshot.state.goals, sport).progress, 68);

	const response = await postJson(first.url, "/api/messages", { text: "/运动 今天练腿" });
	assert.equal(response.status, 201);

	let userMessage = await stream.nextOfType("message.created");
	while (userMessage.message.role !== "user") userMessage = await stream.nextOfType("message.created");
	assert.equal(userMessage.message.threadId, sport);
	const updated = await stream.nextOfType("goal.updated");
	assert.equal(updated.goal.threadId, sport);
	assert.equal(updated.goal.progress, 75);

	const assistantMessage = await stream.nextOfType("message.created");
	assert.equal(assistantMessage.message.role, "assistant");
	assert.equal(assistantMessage.message.threadId, sport);

	await first.close();
	const second = await startGateway(dataDir);
	t.after(() => second.close());
	const state = await getState(second.url);
	assert.equal(goalOf(state.goals, sport).progress, 75);
});

test("a message in the main thread does not update or emit the sport goal", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const stream = await openEvents(server.url);
	t.after(() => stream.close());
	await stream.next();

	await postJson(server.url, "/api/messages", { text: "主线程普通消息" });
	const events = [];
	while (true) {
		const event = await stream.next();
		events.push(event);
		if (event.type === "message.created" && event.message.role === "assistant") break;
	}
	assert.equal(
		events.some((event) => event.type === "goal.updated"),
		false,
	);
	const state = await getState(server.url);
	assert.equal(goalOf(state.goals, sportThreadId(state)).progress, 68);
});

test("goal progress never leaves the 0–100 range", async (t) => {
	const dataDir = await createTestDir();
	t.after(() => rm(dataDir, { recursive: true, force: true }));

	const gateway = await startGateway(dataDir);
	t.after(() => gateway.close());
	const state = await getState(gateway.url);
	const sport = sportThreadId(state);

	for (let index = 0; index < 6; index++) {
		const response = await postJson(gateway.url, "/api/messages", { threadId: sport, text: `训练记录 ${index}` });
		assert.equal(response.status, 201);
	}
	const advanced = await waitForState(
		gateway.url,
		(current) => goalOf(current.goals, sport).progress === 100,
		"the goal to reach 100",
	);
	assert.equal(goalOf(advanced.goals, sport).progress, 100);

	await gateway.close();
	const restarted = await startGateway(dataDir);
	t.after(() => restarted.close());
	assert.equal(goalOf((await getState(restarted.url)).goals, sport).progress, 100);
});

test("two connections receive the same goal update", async (t) => {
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

	await postJson(server.url, "/api/messages", { text: "/运动 今天练腿" });
	const firstUpdate = await first.nextOfType("goal.updated");
	const secondUpdate = await second.nextOfType("goal.updated");
	assert.deepEqual(firstUpdate.goal, secondUpdate.goal);
});
