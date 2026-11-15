// Approvals: the build task requests confirmation, confirm/decline resolve it and restart keeps the outcome.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import type { Approval, State } from "../src/state/types.ts";
import {
	createTestDir,
	getState,
	openEvents,
	postJson,
	startGateway,
	startTestServer,
	waitForState,
} from "./helpers.ts";

function buildTask(state: State) {
	const task = state.tasks.find((candidate) => candidate.title === "构建失败排查");
	assert.ok(task);
	return task;
}

function pendingApproval(state: State): Approval {
	const approval = state.approvals.find((candidate) => candidate.status === "pending");
	assert.ok(approval, "a pending approval exists");
	return approval;
}

async function requestApproval(serverUrl: string): Promise<Approval> {
	const response = await postJson(serverUrl, "/api/messages", { text: "构建失败了，帮我看下" });
	assert.equal(response.status, 201);
	const state = await waitForState(serverUrl, (current) =>
		current.approvals.some((item) => item.status === "pending"),
	);
	return pendingApproval(state);
}

test("a build message moves the task to waiting and requests confirmation with an action and scope", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const stream = await openEvents(server.url);
	t.after(() => stream.close());
	await stream.next();

	await postJson(server.url, "/api/messages", { text: "构建失败了，帮我看下" });

	let waiting = await stream.nextOfType("task.updated");
	while (waiting.task.status !== "waiting") waiting = await stream.nextOfType("task.updated");
	assert.deepEqual(
		waiting.task.steps.map((step) => step.state),
		["done", "done", "done", "pending"],
	);
	const requested = await stream.nextOfType("approval.requested");
	assert.equal(requested.approval.status, "pending");
	assert.match(requested.approval.title, /推送/);
	assert.match(requested.approval.scope, /lockfile/);
	assert.equal(requested.approval.taskId, waiting.task.id);
});

test("confirming completes the task, marks the last step done and emits both events", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());
	const approval = await requestApproval(server.url);

	const stream = await openEvents(server.url);
	t.after(() => stream.close());
	await stream.next();

	const response = await postJson(server.url, `/api/approvals/${approval.id}`, { decision: "confirm" });
	assert.equal(response.status, 200);
	const body = (await response.json()) as { approval: Approval; task: State["tasks"][number] };
	assert.equal(body.approval.status, "confirmed");
	assert.ok(body.approval.resolvedAt);
	assert.equal(body.task.status, "completed");

	const resolved = await stream.nextOfType("approval.resolved");
	assert.equal(resolved.approval.id, approval.id);
	assert.equal(resolved.approval.status, "confirmed");
	const taskUpdate = await stream.nextOfType("task.updated");
	assert.equal(taskUpdate.task.status, "completed");

	const state = await getState(server.url);
	assert.equal(buildTask(state).status, "completed");
	assert.equal(buildTask(state).steps.at(-1)?.state, "done");
	assert.equal(state.approvals.filter((item) => item.status === "pending").length, 0);
});

test("declining cancels the task without marking the last step done", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());
	const approval = await requestApproval(server.url);

	const response = await postJson(server.url, `/api/approvals/${approval.id}`, { decision: "decline" });
	assert.equal(response.status, 200);
	const body = (await response.json()) as { approval: Approval; task: State["tasks"][number] };
	assert.equal(body.approval.status, "declined");
	assert.equal(body.task.status, "cancelled");

	const state = await getState(server.url);
	assert.equal(buildTask(state).status, "cancelled");
	assert.equal(buildTask(state).steps.at(-1)?.state, "pending");
});

test("the same approval cannot be resolved twice", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());
	const approval = await requestApproval(server.url);

	const first = await postJson(server.url, `/api/approvals/${approval.id}`, { decision: "confirm" });
	assert.equal(first.status, 200);
	const second = await postJson(server.url, `/api/approvals/${approval.id}`, { decision: "decline" });
	assert.equal(second.status, 409);
	assert.equal(((await second.json()) as { error: { code: string } }).error.code, "approval_resolved");

	const state = await getState(server.url);
	assert.equal(buildTask(state).status, "completed");
	assert.equal(state.approvals.length, 1);
});

test("a resolved approval stays resolved after a restart and is not requested again", async (t) => {
	const dataDir = await createTestDir();
	t.after(() => rm(dataDir, { recursive: true, force: true }));

	const first = await startGateway(dataDir);
	t.after(() => first.close());
	const approval = await requestApproval(first.url);
	await postJson(first.url, `/api/approvals/${approval.id}`, { decision: "confirm" });
	await first.close();

	const second = await startGateway(dataDir);
	t.after(() => second.close());
	const restored = await getState(second.url);
	assert.equal(restored.approvals.length, 1);
	assert.equal(restored.approvals[0]?.status, "confirmed");
	assert.equal(buildTask(restored).status, "completed");

	await postJson(second.url, "/api/messages", { text: "再跑一次构建" });
	await new Promise((resolve) => setTimeout(resolve, 120));
	const after = await getState(second.url);
	assert.equal(after.approvals.length, 1);
	assert.equal(buildTask(after).status, "completed");
});

test("two tabs see the request and the resolution", async (t) => {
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

	await postJson(server.url, "/api/messages", { text: "构建失败了" });
	const firstRequest = await first.nextOfType("approval.requested");
	const secondRequest = await second.nextOfType("approval.requested");
	assert.equal(firstRequest.approval.id, secondRequest.approval.id);

	const response = await postJson(server.url, `/api/approvals/${firstRequest.approval.id}`, {
		decision: "confirm",
	});
	assert.equal(response.status, 200);
	const firstResolved = await first.nextOfType("approval.resolved");
	const secondResolved = await second.nextOfType("approval.resolved");
	assert.equal(firstResolved.approval.status, "confirmed");
	assert.deepEqual(firstResolved.approval, secondResolved.approval);
});

test("an unknown approval and an invalid decision are rejected", async (t) => {
	const server = await startTestServer();
	t.after(() => server.close());

	const missing = await postJson(server.url, "/api/approvals/missing", { decision: "confirm" });
	assert.equal(missing.status, 404);
	assert.equal(((await missing.json()) as { error: { code: string } }).error.code, "approval_not_found");

	const approval = await requestApproval(server.url);
	const invalid = await postJson(server.url, `/api/approvals/${approval.id}`, { decision: "maybe" });
	assert.equal(invalid.status, 400);
	assert.equal(((await invalid.json()) as { error: { code: string } }).error.code, "invalid_decision");
});
