// Side threads: seeding, `/运动` routing, per-thread transcripts and creation that survives a restart.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import {
	createTestDir,
	getState,
	openEvents,
	postJson,
	startGateway,
	startTestServer,
	waitForState,
} from "./helpers.ts";

function sportThreadOf(threads: { id: string; kind: string; title: string }[]): { id: string } {
	const sport = threads.find((thread) => thread.kind === "side" && thread.title === "运动");
	assert.ok(sport, "the sports side thread exists");
	return sport;
}

test("a /运动 message lands in the sport thread and leaves one pointer in the main thread", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const before = await getState(server.url);
	const sport = sportThreadOf(before.threads);
	const pointersBefore = before.messages.filter((message) => message.kind === "pointer").length;

	const response = await postJson(server.url, "/api/messages", { text: "/运动 今天练腿" });
	assert.equal(response.status, 201);
	const body = (await response.json()) as { message: { id: string; threadId: string; text: string; role: string } };
	assert.equal(body.message.role, "user");
	assert.equal(body.message.threadId, sport.id);
	assert.equal(body.message.text, "今天练腿");

	const state = await waitForState(
		server.url,
		(current) =>
			current.messages.filter((message) => message.threadId === sport.id && message.role === "assistant").length >=
			2,
	);
	const sportMessages = state.messages.filter((message) => message.threadId === sport.id);
	assert.ok(sportMessages.some((message) => message.text === "今天练腿"));
	assert.equal(
		state.messages.some((message) => message.text.includes("/运动")),
		false,
	);

	const pointers = state.messages.filter((message) => message.kind === "pointer");
	assert.equal(pointers.length, pointersBefore + 1);
	assert.match(pointers[pointers.length - 1]?.text ?? "", /^已转到运动/);
	assert.equal(pointers[pointers.length - 1]?.threadId, state.threads.find((thread) => thread.kind === "main")?.id);
});

test("normal messages stay in the selected thread and /运动 inside the sport thread points nowhere", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const state = await getState(server.url);
	const main = state.threads.find((thread) => thread.kind === "main");
	const sport = sportThreadOf(state.threads);
	assert.ok(main);
	const pointersBefore = state.messages.filter((message) => message.kind === "pointer").length;

	const inSport = await postJson(server.url, "/api/messages", { threadId: sport.id, text: "普通训练记录" });
	assert.equal(inSport.status, 201);
	assert.equal(((await inSport.json()) as { message: { threadId: string } }).message.threadId, sport.id);

	const inMain = await postJson(server.url, "/api/messages", { threadId: main.id, text: "普通主线程消息" });
	assert.equal(inMain.status, 201);
	assert.equal(((await inMain.json()) as { message: { threadId: string } }).message.threadId, main.id);

	const routed = await postJson(server.url, "/api/messages", { threadId: sport.id, text: "/运动 核心训练" });
	assert.equal(routed.status, 201);
	const routedBody = (await routed.json()) as { message: { threadId: string; text: string } };
	assert.equal(routedBody.message.threadId, sport.id);
	assert.equal(routedBody.message.text, "核心训练");

	const after = await getState(server.url);
	assert.equal(after.messages.filter((message) => message.kind === "pointer").length, pointersBefore);
});

test("two threads keep their own transcripts", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const state = await getState(server.url);
	const main = state.threads.find((thread) => thread.kind === "main");
	const sport = sportThreadOf(state.threads);
	assert.ok(main);

	await postJson(server.url, "/api/messages", { threadId: main.id, text: "主线程私有内容" });
	await postJson(server.url, "/api/messages", { threadId: sport.id, text: "旁聊私有内容" });
	const after = await waitForState(
		server.url,
		(current) =>
			current.messages.some((message) => message.text === "主线程私有内容") &&
			current.messages.some((message) => message.text === "旁聊私有内容"),
	);
	for (const message of after.messages) {
		if (message.text === "主线程私有内容") assert.equal(message.threadId, main.id);
		if (message.text === "旁聊私有内容") assert.equal(message.threadId, sport.id);
	}
	const mainMessages = after.messages.filter((message) => message.threadId === main.id);
	const sportMessages = after.messages.filter((message) => message.threadId === sport.id);
	assert.deepEqual(
		mainMessages.filter((message) => message.text === "旁聊私有内容"),
		[],
	);
	assert.deepEqual(
		sportMessages.filter((message) => message.text === "主线程私有内容"),
		[],
	);
});

test("a new side thread is announced over SSE, opens empty and survives a restart", async (t) => {
	const dataDir = await createTestDir();
	t.after(() => rm(dataDir, { recursive: true, force: true }));

	const first = await startGateway(dataDir);
	const stream = await openEvents(first.url);
	t.after(() => stream.close());
	await stream.next();

	const response = await postJson(first.url, "/api/threads", { title: "阅读" });
	assert.equal(response.status, 201);
	const body = (await response.json()) as { thread: { id: string; kind: string; title: string } };
	assert.equal(body.thread.kind, "side");
	assert.equal(body.thread.title, "阅读");

	const announced = await stream.nextOfType("thread.created");
	assert.equal(announced.thread.id, body.thread.id);

	const state = await getState(first.url);
	assert.ok(state.threads.some((thread) => thread.id === body.thread.id));
	assert.equal(state.messages.filter((message) => message.threadId === body.thread.id).length, 0);
	await first.close();

	const second = await startGateway(dataDir);
	t.after(() => second.close());
	const restarted = await getState(second.url);
	const thread = restarted.threads.find((candidate) => candidate.id === body.thread.id);
	assert.ok(thread);
	assert.equal(thread.title, "阅读");
	assert.equal(restarted.messages.filter((message) => message.threadId === body.thread.id).length, 0);
});

test("an empty routed message and an invalid thread title are rejected", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const emptyRoute = await postJson(server.url, "/api/messages", { text: "/运动   " });
	assert.equal(emptyRoute.status, 400);
	assert.equal(((await emptyRoute.json()) as { error: { code: string } }).error.code, "empty_routed_text");

	for (const body of [{ title: 42 }, { title: "   " }]) {
		const response = await postJson(server.url, "/api/threads", body);
		assert.equal(response.status, 400);
		const payload = (await response.json()) as { error: { code: string; message: string } };
		assert.ok(payload.error.message.length > 0);
	}
});

test("long thread titles are stored intact for the sidebar to truncate", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const title = "这是一个非常非常长的旁聊标题，用来确认侧栏不会把布局撑破，也不会产生横向滚动条".repeat(2);
	const response = await postJson(server.url, "/api/threads", { title });
	assert.equal(response.status, 201);
	const body = (await response.json()) as { thread: { id: string; title: string } };
	assert.equal(body.thread.title, title);

	const state = await getState(server.url);
	assert.equal(state.threads.find((thread) => thread.id === body.thread.id)?.title, title);
});
