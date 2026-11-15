// Persistence: messages survive restarts, a new database is seeded, reset restores the seed and writes never race.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { chmod, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	createTestDir,
	getState,
	openEvents,
	postJson,
	startGateway,
	startTestServer,
	waitForState,
} from "./helpers.ts";

const serverEntry = fileURLToPath(new URL("../src/server.ts", import.meta.url));
const resetEntry = fileURLToPath(new URL("../scripts/reset.ts", import.meta.url));

test("messages and threads survive a gateway restart in the same order", async (t) => {
	const dataDir = await createTestDir();
	t.after(() => rm(dataDir, { recursive: true, force: true }));

	const first = await startGateway(dataDir);
	for (const text of ["第一条", "第二条", "第三条"]) {
		const response = await postJson(first.url, "/api/messages", { text });
		assert.equal(response.status, 201);
	}
	await waitForState(
		first.url,
		(state) => state.messages.filter((message) => message.role === "assistant").length >= 5,
	);
	const before = await getState(first.url);
	await first.close();

	const second = await startGateway(dataDir);
	t.after(() => second.close());
	const after = await getState(second.url);
	assert.deepEqual(after.threads, before.threads);
	assert.deepEqual(after.messages, before.messages);
	assert.ok(after.messages.some((message) => message.text === "第三条"));
});

test("a new data directory is created and seeded", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const state = await getState(server.url);
	assert.equal(state.threads.length, 2);
	assert.equal(state.threads[0]?.kind, "main");
	assert.equal(state.threads[1]?.kind, "side");
	assert.equal(state.messages.length, 3);
	assert.match(state.messages[0]?.text ?? "", /早上好/);
});

test("reset clears messages and returns the page to the seed state over SSE", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const stream = await openEvents(server.url);
	t.after(() => stream.close());
	await stream.next();

	await postJson(server.url, "/api/messages", { text: "重置前的消息" });
	await waitForState(server.url, (state) => state.messages.length >= 3);

	const reset = await fetch(`${server.url}/api/dev/reset`, { method: "POST" });
	assert.equal(reset.status, 200);
	const resetState = (await reset.json()) as { threads: unknown[]; messages: { text: string }[] };
	assert.equal(resetState.threads.length, 2);
	assert.equal(resetState.messages.length, 3);

	const event = await stream.nextOfType("snapshot");
	assert.equal(event.state.threads.length, 2);
	assert.equal(event.state.messages.length, 3);

	const state = await getState(server.url);
	assert.equal(
		state.messages.some((message) => message.text === "重置前的消息"),
		false,
	);
});

test("the reset command reseeds a stopped gateway's data directory", async (t) => {
	const dataDir = await createTestDir();
	t.after(() => rm(dataDir, { recursive: true, force: true }));

	const gateway = await startGateway(dataDir);
	await postJson(gateway.url, "/api/messages", { text: "命令行重置前的消息" });
	await waitForState(gateway.url, (state) => state.messages.length >= 3);
	await gateway.close();

	const child = spawn(process.execPath, [resetEntry], {
		env: { ...process.env, ASSISTANT_DATA_DIR: dataDir, PORT: "1", HOST: "127.0.0.1" },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		stdout += chunk;
	});
	child.stderr.on("data", (chunk: string) => {
		stderr += chunk;
	});
	const [code] = await once(child, "close");
	assert.equal(code, 0, stderr);
	assert.match(stdout, /reset/);

	const restarted = await startGateway(dataDir);
	t.after(() => restarted.close());
	const state = await getState(restarted.url);
	assert.equal(state.messages.length, 3);
	assert.equal(
		state.messages.some((message) => message.text === "命令行重置前的消息"),
		false,
	);
});

test("the reset command resets a running gateway and cancels its pending reply", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());
	const port = new URL(server.url).port;

	const response = await postJson(server.url, "/api/messages", { text: "运行中重置前的消息" });
	assert.equal(response.status, 201);

	const child = spawn(process.execPath, [resetEntry], {
		env: { ...process.env, ASSISTANT_DATA_DIR: server.dataDir, HOST: "127.0.0.1", PORT: port },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		stderr += chunk;
	});
	const [code] = await once(child, "close");
	assert.equal(code, 0, stderr);

	const state = await waitForState(server.url, (current) => current.messages.length === 3);
	assert.equal(state.threads.length, 2);
	assert.match(state.messages[0]?.text ?? "", /早上好/);
	assert.equal(
		state.messages.some((message) => message.text === "运行中重置前的消息"),
		false,
	);

	// The gateway survived the reset and still answers.
	const after = await postJson(server.url, "/api/messages", { text: "重置后的消息" });
	assert.equal(after.status, 201);
	await waitForState(server.url, (current) => current.messages.some((message) => message.text === "重置后的消息"));
});

test("a corrupt state database fails startup with the database path in the reason", async (t) => {
	const dataDir = await createTestDir();
	t.after(() => rm(dataDir, { recursive: true, force: true }));
	writeFileSync(join(dataDir, "state.db"), "this is not a sqlite database");

	const child = spawn(process.execPath, [serverEntry], {
		env: { ...process.env, HOST: "127.0.0.1", PORT: "0", ASSISTANT_DATA_DIR: dataDir },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		stderr += chunk;
	});
	const [code] = await once(child, "close");
	assert.equal(code, 1);
	assert.match(stderr, /cannot open the assistant state database/);
	assert.ok(stderr.includes(join(dataDir, "state.db")), stderr);
});

test(
	"an unwritable data directory fails startup with a readable reason",
	{ skip: process.getuid?.() === 0 ? "running as root ignores directory permissions" : false },
	async (t) => {
		const dataDir = await createTestDir();
		t.after(async () => {
			await chmod(dataDir, 0o700);
			await rm(dataDir, { recursive: true, force: true });
		});
		await chmod(dataDir, 0o500);

		const child = spawn(process.execPath, [serverEntry], {
			env: { ...process.env, HOST: "127.0.0.1", PORT: "0", ASSISTANT_DATA_DIR: dataDir },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stderr = "";
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});
		const [code] = await once(child, "close");
		assert.equal(code, 1);
		assert.match(stderr, /cannot open the assistant state database/);
	},
);

test("concurrent sends from two clients lose nothing and keep sequence order", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const texts = Array.from({ length: 10 }, (_, index) => `并发消息 ${index}`);
	const responses = await Promise.all(texts.map((text) => postJson(server.url, "/api/messages", { text })));
	assert.ok(responses.every((response) => response.status === 201));

	const state = await waitForState(
		server.url,
		(current) => current.messages.filter((message) => message.role === "assistant").length >= 12,
	);
	assert.equal(new Set(state.messages.map((message) => message.id)).size, state.messages.length);
	for (const text of texts) {
		assert.equal(state.messages.filter((message) => message.text === text).length, 1, text);
	}
	for (let index = 1; index < state.messages.length; index++) {
		assert.ok(state.messages[index].seq > state.messages[index - 1].seq, "sequence increases with storage order");
	}
});

test("a reconnect receives every stored message exactly once", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	for (const text of ["重连一", "重连二"]) {
		await postJson(server.url, "/api/messages", { text });
	}
	const state = await waitForState(
		server.url,
		(current) => current.messages.filter((message) => message.role === "assistant").length >= 4,
	);

	const stream = await openEvents(server.url);
	t.after(() => stream.close());
	const snapshot = await stream.next();
	assert.equal(snapshot.type, "snapshot");
	if (snapshot.type !== "snapshot") return;
	assert.deepEqual(snapshot.state, state);
	assert.equal(new Set(snapshot.state.messages.map((message) => message.id)).size, snapshot.state.messages.length);
});
