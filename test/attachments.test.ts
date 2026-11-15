// Attachments: upload rules, the message card, reading the file back and persistence across a restart.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { MAX_ATTACHMENT_BYTES } from "../src/uploads.ts";
import {
	createTestDir,
	getState,
	openEvents,
	startGateway,
	startTestServer,
	uploadFile,
	waitForState,
} from "./helpers.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

function sportThreadId(state: Awaited<ReturnType<typeof getState>>): string {
	const sport = state.threads.find((thread) => thread.kind === "side" && thread.title === "运动");
	assert.ok(sport);
	return sport.id;
}

test("a text upload creates an attachment message and both open tabs see the event", async (t) => {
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

	const data = Buffer.from("hello attachment");
	const response = await uploadFile(server.url, "/api/attachments", data, "text/plain", "notes.txt");
	assert.equal(response.status, 201);
	const body = (await response.json()) as {
		message: { id: string; kind: string; role: string; threadId: string };
		attachment: { id: string; filename: string; mime: string; size: number };
	};
	assert.equal(body.message.kind, "attachment");
	assert.equal(body.message.role, "user");
	assert.equal(body.attachment.filename, "notes.txt");
	assert.equal(body.attachment.mime, "text/plain");
	assert.equal(body.attachment.size, data.length);

	const messageEvent = await first.nextOfType("message.created");
	assert.equal(messageEvent.message.id, body.message.id);
	const firstAttachment = await first.nextOfType("attachment.created");
	const secondAttachment = await second.nextOfType("attachment.created");
	assert.deepEqual(firstAttachment.attachment, secondAttachment.attachment);

	const file = await fetch(`${server.url}/api/attachments/${body.attachment.id}`);
	assert.equal(file.status, 200);
	assert.match(file.headers.get("content-type") ?? "", /^text\/plain/);
	assert.match(file.headers.get("content-disposition") ?? "", /notes\.txt/);
	assert.equal(await file.text(), "hello attachment");

	const state = await waitForState(server.url, (current) =>
		current.messages.some((message) => message.role === "assistant" && message.text.includes("notes.txt")),
	);
	assert.equal(state.attachments.length, 1);
});

test("an image upload survives a restart and can be read byte for byte", async (t) => {
	const dataDir = await createTestDir();
	t.after(() => rm(dataDir, { recursive: true, force: true }));

	const first = await startGateway(dataDir);
	const response = await uploadFile(first.url, "/api/attachments", PNG, "image/png", "训练记录.png");
	assert.equal(response.status, 201);
	const body = (await response.json()) as { attachment: { id: string; filename: string } };
	assert.equal(body.attachment.filename, "训练记录.png");
	await first.close();

	const second = await startGateway(dataDir);
	t.after(() => second.close());
	const state = await getState(second.url);
	const stored = state.attachments.find((attachment) => attachment.id === body.attachment.id);
	assert.ok(stored);
	assert.equal(stored.mime, "image/png");
	assert.equal(stored.size, PNG.length);

	const file = await fetch(`${second.url}/api/attachments/${body.attachment.id}`);
	assert.equal(file.status, 200);
	assert.deepEqual(Buffer.from(await file.arrayBuffer()), PNG);
});

test("an upload over 10 MB is rejected and stores nothing", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());
	const before = await getState(server.url);

	const data = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 0x61);
	const response = await uploadFile(server.url, "/api/attachments", data, "text/plain", "big.txt");
	assert.equal(response.status, 413);
	const payload = (await response.json()) as { error: { code: string; message: string } };
	assert.equal(payload.error.code, "payload_too_large");
	assert.ok(payload.error.message.length > 0);

	const after = await getState(server.url);
	assert.equal(after.messages.length, before.messages.length);
	assert.equal(after.attachments.length, before.attachments.length);
});

test("unsupported types, missing filenames and empty files are rejected", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());
	const before = await getState(server.url);

	const zip = await uploadFile(server.url, "/api/attachments", Buffer.from("PK"), "application/zip", "a.zip");
	assert.equal(zip.status, 415);
	assert.equal(((await zip.json()) as { error: { code: string } }).error.code, "unsupported_media_type");

	const missingName = await fetch(`${server.url}/api/attachments`, {
		method: "POST",
		headers: { "content-type": "text/plain" },
		body: Buffer.from("hello"),
	});
	assert.equal(missingName.status, 400);
	assert.equal(((await missingName.json()) as { error: { code: string } }).error.code, "invalid_filename");

	const empty = await uploadFile(server.url, "/api/attachments", Buffer.alloc(0), "text/plain", "empty.txt");
	assert.equal(empty.status, 400);
	assert.equal(((await empty.json()) as { error: { code: string } }).error.code, "empty_file");

	const after = await getState(server.url);
	assert.equal(after.messages.length, before.messages.length);
	assert.equal(after.attachments.length, before.attachments.length);
});

test("an upload belongs to the selected thread and confirms there", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());
	const state = await getState(server.url);
	const sport = sportThreadId(state);

	const response = await uploadFile(
		server.url,
		`/api/attachments?threadId=${sport}`,
		Buffer.from("周二 5 公里"),
		"text/plain",
		"run.txt",
	);
	assert.equal(response.status, 201);
	const body = (await response.json()) as { message: { threadId: string } };
	assert.equal(body.message.threadId, sport);

	const after = await waitForState(server.url, (current) =>
		current.messages.some((message) => message.threadId === sport && message.text.includes("run.txt")),
	);
	assert.ok(after.attachments.length >= 1);
});

test("the reset endpoint removes attachment records and their files", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const response = await uploadFile(
		server.url,
		"/api/attachments",
		Buffer.from("temporary"),
		"text/plain",
		"temp.txt",
	);
	assert.equal(response.status, 201);
	const body = (await response.json()) as { attachment: { id: string } };
	assert.equal((await fetch(`${server.url}/api/attachments/${body.attachment.id}`)).status, 200);

	const reset = await fetch(`${server.url}/api/dev/reset`, { method: "POST" });
	assert.equal(reset.status, 200);
	const state = await getState(server.url);
	assert.equal(state.attachments.length, 0);
	assert.equal((await fetch(`${server.url}/api/attachments/${body.attachment.id}`)).status, 404);
	assert.equal(existsSync(join(server.dataDir, "uploads")), false);
});

test("an unknown attachment id answers 404", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const response = await fetch(`${server.url}/api/attachments/missing`);
	assert.equal(response.status, 404);
	assert.equal(((await response.json()) as { error: { code: string } }).error.code, "attachment_not_found");
});
