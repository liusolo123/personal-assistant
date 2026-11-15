// The SSE contract: snapshot first, ordered message events, two connections and reconnect recovery.
import assert from "node:assert/strict";
import { test } from "node:test";
import { getState, openEvents, postJson, startTestServer } from "./helpers.ts";

test("a new connection starts with a snapshot that matches the state endpoint", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const stream = await openEvents(server.url);
	t.after(() => stream.close());

	const event = await stream.next();
	assert.equal(event.type, "snapshot");
	if (event.type !== "snapshot") return;
	assert.deepEqual(event.state, await getState(server.url));
});

test("a sent message produces the user message, streamed deltas and the assistant message in order", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const stream = await openEvents(server.url);
	t.after(() => stream.close());
	await stream.next();

	const response = await postJson(server.url, "/api/messages", { text: "流式回复测试" });
	assert.equal(response.status, 201);
	const accepted = (await response.json()) as { message: { id: string } };

	const events = [];
	let assistantId = "";
	while (true) {
		const event = await stream.next();
		events.push(event);
		if (event.type === "message.created" && event.message.role === "assistant") {
			assistantId = event.message.id;
			break;
		}
	}

	const userIndex = events.findIndex((event) => event.type === "message.created" && event.message.role === "user");
	assert.ok(userIndex >= 0, "the user message arrives first");
	if (events[userIndex]?.type === "message.created") {
		assert.equal(events[userIndex].message.id, accepted.message.id);
	}

	const deltaIndexes = events.flatMap((event, index) => (event.type === "message.delta" ? [index] : []));
	assert.ok(deltaIndexes.length >= 1, "at least one delta is streamed");
	assert.ok(deltaIndexes[0] > userIndex, "deltas follow the user message");

	const deltas = events.flatMap((event) => (event.type === "message.delta" ? [event] : []));
	assert.ok(
		deltas.every((delta) => delta.messageId === assistantId),
		"all deltas belong to the final message",
	);
	assert.deepEqual(
		deltas.map((delta) => delta.index),
		deltas.map((_, index) => index),
		"delta indexes are consecutive",
	);

	const last = events[events.length - 1];
	assert.equal(last.type, "message.created");
	if (last.type !== "message.created") return;
	assert.equal(last.message.id, assistantId);
	assert.equal(deltas.map((delta) => delta.delta).join(""), last.message.text);
});

test("two connections receive the same message events", async (t) => {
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

	const response = await postJson(server.url, "/api/messages", { text: "两个标签页" });
	assert.equal(response.status, 201);
	const accepted = (await response.json()) as { message: { id: string } };

	const firstEvent = await first.nextOfType("message.created");
	const secondEvent = await second.nextOfType("message.created");
	assert.equal(firstEvent.message.id, accepted.message.id);
	assert.equal(secondEvent.message.id, accepted.message.id);
	assert.equal(firstEvent.seq, secondEvent.seq);
});

test("a reconnecting client receives a full snapshot with the messages it missed", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const first = await openEvents(server.url);
	await first.next();
	await postJson(server.url, "/api/messages", { text: "断线前的消息" });
	await first.nextOfType("message.created");
	first.close();

	const second = await openEvents(server.url);
	t.after(() => second.close());
	const snapshot = await second.next();
	assert.equal(snapshot.type, "snapshot");
	if (snapshot.type !== "snapshot") return;
	assert.ok(snapshot.state.messages.some((message) => message.text === "断线前的消息"));
	assert.deepEqual(snapshot.state, await getState(server.url));
});
