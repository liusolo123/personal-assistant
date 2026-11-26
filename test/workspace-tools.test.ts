import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { openPiSession } from "../src/main-thread/pi-session.ts";
import { type WorkspaceAccess, workspaceTools } from "../src/main-thread/workspace-tools.ts";

test("Pi tools execute in a private conversation workspace", { skip: !existsSync("/usr/bin/bwrap") }, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "assistant-workspace-test-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const workspace = join(dir, "workspaces", "main");
	const another = join(dir, "workspaces", "side");
	const secret = join(dir, "pi", "auth.json");
	await mkdir(another, { recursive: true });
	await writeFile(join(another, "note.txt"), "side-only");
	await mkdir(join(dir, "pi"));
	await writeFile(secret, "synthetic-secret");
	let attachment: WorkspaceAccess | undefined;
	const customTools = workspaceTools(workspace, () => attachment);
	const session = await openPiSession(SessionManager.inMemory(dir), {
		agentDir: join(dir, "test-agent"),
		customTools,
		tools: customTools.map(({ name }) => name),
	});
	t.after(() => session.dispose());
	assert.deepEqual(session.getActiveToolNames().sort(), ["bash", "edit", "read", "write"]);
	const invoke = (name: string, args: Record<string, unknown>) => {
		const tool = session.agent.state.tools.find((entry) => entry.name === name);
		assert(tool);
		return tool.execute(`workspace-${name}`, args);
	};
	const text = (result: Awaited<ReturnType<typeof invoke>>) => {
		assert.equal(result.isError, undefined);
		const block = result.content[0];
		assert.equal(block?.type, "text");
		return block.text;
	};
	text(await invoke("write", { path: "note.txt", content: "before\n" }));
	text(await invoke("edit", { path: "note.txt", edits: [{ oldText: "before", newText: "after" }] }));
	assert.match(text(await invoke("read", { path: "note.txt" })), /after/);
	assert.match(text(await invoke("bash", { command: "pwd && cat note.txt" })), /\/workspace\nafter/);
	assert.equal(await readFile(join(workspace, "note.txt"), "utf8"), "after\n");

	const escaped = await invoke("read", { path: secret });
	assert.equal(escaped.isError, true);
	assert.equal(
		(await invoke("write", { path: "/var/lib/personal-assistant/workspaces/side/note.txt", content: "changed" }))
			.isError,
		true,
	);
	assert.equal(await readFile(join(another, "note.txt"), "utf8"), "side-only");
	text(await invoke("bash", { command: `ln -s '${secret}' outside && test ! -e '${another}/note.txt'` }));
	assert.equal((await invoke("read", { path: "outside" })).isError, true);
	assert.notEqual(
		text(await invoke("bash", { command: "readlink /proc/self/ns/net" })).trim(),
		await readlink("/proc/self/ns/net"),
	);
	const originals = join(dir, "attachment-originals");
	await mkdir(originals);
	const original = join(originals, "训练.md");
	await writeFile(original, "original-markdown\n");
	await writeFile(join(originals, "draft.md"), "draft-only");
	const path = "/workspace/attachments/sent/训练.md";
	assert.equal((await invoke("read", { path })).isError, true);
	attachment = { mounts: [{ hostPath: original, path }], results: new Map() };
	assert.match(text(await invoke("read", { path })), /only during this attachment task/);
	assert.match(JSON.stringify(attachment.results.get("workspace-read")), /original-markdown/);
	assert.equal((await invoke("write", { path, content: "changed" })).isError, true);
	assert.equal(
		(await invoke("edit", { path, edits: [{ oldText: "original-markdown", newText: "changed" }] })).isError,
		true,
	);
	text(
		await invoke("bash", {
			command: `test ! -e '${originals}/draft.md' && test "$(find attachments -type f | wc -l)" -eq 1 && ! rm -- '${path}'`,
		}),
	);
	assert.equal(await readFile(original, "utf8"), "original-markdown\n");
	attachment = undefined;
	assert.equal((await invoke("read", { path })).isError, true);
});

// Also proves the Node runner starts under the 512MB address-space cap (ADR 0028).
test("bash gets the widened time and file limits", { skip: !existsSync("/usr/bin/bwrap") }, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "assistant-workspace-limits-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const customTools = workspaceTools(join(dir, "workspace"));
	const session = await openPiSession(SessionManager.inMemory(dir), {
		agentDir: join(dir, "agent"),
		customTools,
		tools: customTools.map(({ name }) => name),
	});
	t.after(() => session.dispose());
	const bash = session.agent.state.tools.find((entry) => entry.name === "bash");
	assert(bash);
	const result = await bash.execute("limits", {
		command: "sleep 32 && dd if=/dev/zero of=big.bin bs=1M count=20 && stat -c %s big.bin",
	});
	assert.equal(result.isError, undefined);
	const block = result.content[0];
	assert(block?.type === "text");
	assert.match(block.text, /20971520/);
});
