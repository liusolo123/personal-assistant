// The HTTP contract: the seeded state, accepted messages, rejected input and the shell files.
import assert from "node:assert/strict";
import { test } from "node:test";
import { getState, postJson, postRaw, startTestServer } from "./helpers.ts";

test("the state endpoint returns the main thread, the sport thread and their seeded conversation", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const state = await getState(server.url);
	const main = state.threads.find((thread) => thread.kind === "main");
	assert.ok(main);
	assert.equal(main.title, "主要聊天");
	const sport = state.threads.find((thread) => thread.kind === "side" && thread.title === "运动");
	assert.ok(sport);

	const mainMessages = state.messages.filter((message) => message.threadId === main.id);
	assert.ok(mainMessages.length > 0);
	assert.ok(mainMessages.some((message) => message.role === "assistant"));
	const sportMessages = state.messages.filter((message) => message.threadId === sport.id);
	assert.equal(sportMessages.length, 2);
	assert.ok(sportMessages.every((message) => message.threadId === sport.id));
});

test("a valid message is accepted immediately and stored in the main thread", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const response = await postJson(server.url, "/api/messages", { text: "你好，测试消息" });
	assert.equal(response.status, 201);
	const body = (await response.json()) as { message: { id: string; role: string; text: string } };
	assert.equal(body.message.role, "user");
	assert.equal(body.message.text, "你好，测试消息");

	const state = await getState(server.url);
	const stored = state.messages.find((message) => message.id === body.message.id);
	assert.ok(stored);
	assert.equal(stored.text, "你好，测试消息");
});

test("empty, missing and non-string text is rejected with a readable reason", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());
	const before = await getState(server.url);

	for (const [body, code] of [
		[{ text: "   " }, "empty_text"],
		[{}, "invalid_text"],
		[{ text: 42 }, "invalid_text"],
		[{ threadId: 7, text: "hello" }, "invalid_thread_id"],
	] as const) {
		const response = await postJson(server.url, "/api/messages", body);
		assert.equal(response.status, 400);
		const payload = (await response.json()) as { error: { code: string; message: string } };
		assert.equal(payload.error.code, code);
		assert.ok(payload.error.message.length > 0);
	}

	const malformed = await postRaw(server.url, "/api/messages", "{");
	assert.equal(malformed.status, 400);
	assert.equal(((await malformed.json()) as { error: { code: string } }).error.code, "invalid_json");

	const after = await getState(server.url);
	assert.equal(after.messages.length, before.messages.length);
});

test("an unknown thread is rejected instead of writing to another thread", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const response = await postJson(server.url, "/api/messages", { threadId: "missing", text: "hello" });
	assert.equal(response.status, 404);
	assert.equal(((await response.json()) as { error: { code: string } }).error.code, "thread_not_found");
});

test("unknown API routes and wrong methods answer with JSON errors", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const missing = await fetch(`${server.url}/api/nope`);
	assert.equal(missing.status, 404);
	assert.equal(((await missing.json()) as { error: { code: string } }).error.code, "not_found");

	const wrongMethod = await fetch(`${server.url}/api/messages`);
	assert.equal(wrongMethod.status, 405);
	assert.equal(((await wrongMethod.json()) as { error: { code: string } }).error.code, "method_not_allowed");
});

test("the shell, its styles and its script are served", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const page = await fetch(`${server.url}/`);
	assert.equal(page.status, 200);
	assert.match(page.headers.get("content-type") ?? "", /text\/html/);
	const html = await page.text();
	assert.match(html, /id="shell"/);
	assert.match(html, /id="composer"/);
	assert.match(html, /id="threads"/);

	for (const path of ["/app.css", "/app.js"]) {
		const response = await fetch(`${server.url}${path}`);
		assert.equal(response.status, 200, path);
		assert.ok((await response.text()).length > 0, path);
	}
});
