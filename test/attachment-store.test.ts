import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { RequestStore } from "../src/main-thread/request-store.ts";

test("new originals live on disk; old SQLite originals and leases still work", (t) => {
	const root = mkdtempSync(join(tmpdir(), "assistant-attachment-storage-"));
	const queue = join(root, "main-queue.db");
	new RequestStore(root).close();
	const legacy = new DatabaseSync(queue);
	legacy.exec("ALTER TABLE attachments DROP COLUMN file_digest");
	legacy
		.prepare(`INSERT INTO attachments (id, request_id, name, format, size, original, sent, created_at)
		VALUES ('old', 'old-request', '运动.md', 'md', 3, ?, 1, 0)`)
		.run(Buffer.from("old"));
	legacy.close();
	const originals = join(root, "attachment-originals");
	mkdirSync(join(originals, "orphan"));
	writeFileSync(join(originals, "orphan", "test.md"), "uncommitted");
	const store = new RequestStore(root);
	t.after(() => {
		store.close();
		rmSync(root, { recursive: true, force: true });
	});
	assert.equal(existsSync(join(originals, "orphan")), false);
	const old = store.attachments.open("old");
	assert(old);
	assert.equal(old.path, undefined);
	assert.equal(Buffer.from(old.read()).toString(), "old");
	assert.equal(store.attachments.remove("old", undefined), "busy");
	old.release();
	assert.equal(store.attachments.remove("old", undefined), "removed");
	assert.equal(store.attachments.info("old")?.deleted, true);

	const file = { id: "new", requestId: "upload", name: "运动.md", format: "md", bytes: Buffer.from("new") } as const;
	assert.equal(store.attachments.stage(file), "stored");
	assert.equal(store.attachments.stage(file), "stored");
	assert.equal(store.attachments.stage({ ...file, bytes: Buffer.from("different") }), "conflict");
	assert.equal(store.attachments.open("new"), undefined);
	const second = { ...file, id: "second", bytes: Buffer.from("second") };
	assert.equal(store.attachments.stage(second), "stored");
	const digest = createHash("sha256").update("new\nsecond\n").digest("hex");
	assert(store.accept("upload", "", 1, undefined, digest));
	const firstPath = join(originals, "new", file.name);
	assert.equal(readFileSync(firstPath, "utf8"), "new");
	assert.equal(readFileSync(join(originals, "second", file.name), "utf8"), "second");
	const db = new DatabaseSync(queue, { readOnly: true });
	try {
		assert.equal(db.prepare("SELECT original FROM attachments WHERE id = 'new'").get()?.original, null);
	} finally {
		db.close();
	}
	const first = store.attachments.open("new");
	assert(first);
	assert.equal(first.path, firstPath);
	assert.equal(store.attachments.remove("new", undefined), "busy");
	first.release();
	assert.equal(store.attachments.remove("new", undefined), "removed");
	assert.equal(existsSync(firstPath), false);
	assert.equal(store.attachments.info("new")?.deleted, true);
});
