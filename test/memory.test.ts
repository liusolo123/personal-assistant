// Verifies the shared Markdown through HTTP, the actual Pi model request, and the management page.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { digest, sectionedMemory } from "../src/main-thread/memory-markdown.ts";
import type { MemoryStore } from "../src/main-thread/memory-store.ts";
import { Browser, CHROMIUM } from "./browser-support.ts";

type Memory = ReturnType<MemoryStore["snapshot"]>;
type Reflection = Memory["reflection"];
type Request = { requestId: string; status: string; user: { text: string }; replies: { text: string }[] };
type ModelCall = {
	id: string;
	text: string;
	markdown: string | null;
	system: string | null;
	refs: { entries: { ref: string; kind: string }[]; userRefs: (number | null)[] } | null;
	context: string;
};
const fixture = fileURLToPath(new URL("fixtures/side-thread-process.ts", import.meta.url));
const empty = sectionedMemory("", "");

test("ordinary requests get the full latest list, even after tools; history and compaction get none", async (t) => {
	const app = await start(t, await temp(t));
	await app.message("main", "before", "open main");
	const side = await app.create("读书笔记");
	await app.message(side, "evidence", "读书清单的作者是 history-source-xyz");
	await app.submit("main", "hold", "run memory batch");
	await app.waitLog(/batch main/);
	const remember = await app.message(side, "remember", "请记住我工作时喜欢纯音乐");
	assert.equal(remember.replies.at(-1)?.text, "已记忆");
	const edited = await app.save(
		(await app.memory()).version,
		sectionedMemory("### 工作偏好\n\n- 我工作时喜欢纯音乐\n- shared-memory-only-xyz", ""),
	);
	app.send("release main");
	await app.request("main", "hold");
	const calls = app.calls().filter(({ id }) => id === "main");
	assert.equal(calls[0].markdown, empty);
	assert.equal(calls[1].markdown, empty);
	assert.equal(calls[2].markdown, edited.markdown);
	assert.doesNotMatch(calls[2].context, /history-source-xyz/);
	const corrected = await app.message(side, "correct", "把记忆里的纯音乐改成我工作时喜欢人声");
	assert.equal(corrected.replies.at(-1)?.text, "已记忆");
	await app.message("main", "after", "next ordinary");
	const next = app.calls().at(-1);
	assert.equal(next?.markdown, (await app.memory()).markdown);
	assert.match(next?.context ?? "", /喜欢人声/);
	assert.doesNotMatch(next?.context ?? "", /纯音乐|history-source-xyz/);
	await app.forget(0);
	await app.message(side, "private-input", "记住 main-private-control-xyz");
	await app.forget(1);
	await app.message("main", "forgotten", "regular history filler ".repeat(1800));
	await app.message("main", "more-history", "regular history filler ".repeat(1800));
	assert.doesNotMatch(app.calls().at(-1)?.context ?? "", /纯音乐|喜欢人声|main-private-control-xyz/);
	app.send("compact main");
	await app.waitLog(/compacted main/);
	const compaction = app.calls().at(-1);
	assert.equal(compaction?.markdown, null);
	assert.doesNotMatch(
		compaction?.context ?? "",
		/shared-memory-only-xyz|纯音乐|喜欢人声|history-source-xyz|main-private-control-xyz/,
	);
	const raw = await readFile(join(app.dir, "main.jsonl"), "utf8");
	assert.doesNotMatch(raw, /shared-memory-only-xyz|personal_assistant_memory|history-source-xyz/);
	assert.match(await readFile(join(app.dir, "threads", side, "main.jsonl"), "utf8"), /我工作时喜欢纯音乐/);
});

test("personal facts need no second consent and recognizable credentials are rejected", async (t) => {
	const app = await start(t, await temp(t));
	assert.equal((await app.message("main", "sensitive", "记住我对花生过敏")).replies.at(-1)?.text, "已记忆");
	assert.equal(await app.write("main", "salary", { text: "我的工资是每月三万元", evidence: [-1] }), "saved");
	assert.equal(await app.write("main", "policy", { text: "我习惯用密码管理器保存登录信息" }), "saved");
	assert.equal(await app.write("main", "credential", { text: "密码是 test-credential-xyz" }), "credential");
	const current = await app.memory();
	assert.deepEqual(
		current.entries.map(({ text }) => text),
		["我对花生过敏", "我的工资是每月三万元", "我习惯用密码管理器保存登录信息"],
	);
	const draft = `${current.markdown}\n- 我的邮箱是 test@example.test\n`;
	await app.api("/api/memory", { version: current.version, markdown: `${draft}- 验证码 937215\n` }, 422);
	assert.equal((await app.memory()).version, current.version);
	assert.equal((await app.save(current.version, draft)).markdown, draft);
});

test("a contextual remember request reaches the model with the earlier user message", async (t) => {
	const app = await start(t, await temp(t));
	const before = "我的纸质周计划贴在书桌左侧";
	assert.equal((await app.message("main", "unclear", "记住这件事")).replies.at(-1)?.text, "你想记住哪件事？");
	assert.equal((await app.memory()).entries.length, 0);
	await app.message("main", "context", before);
	assert.equal((await app.message("main", "remember", "记住这件事")).replies.at(-1)?.text, "已记忆");
	assert.deepEqual(
		(await app.memory()).entries.map(({ text }) => text),
		[before],
	);
});

test("parallel item edits, stale saves, selective forgetting and restart", async (t) => {
	const dir = await temp(t);
	const app = await start(t, dir);
	const side = await app.create("整理");
	const markdown = sectionedMemory(
		"### 工作\n\n1. 松木旧稿\n   - 保留在松木条目中的明细\n2. 纸笔旧稿\n\n### 示例\n\n> - 这里不是一条记忆\n\n- 正常的第三条",
		"",
	);
	const original = await app.save((await app.memory()).version, markdown);
	assert.equal(original.entries.length, 3);
	await Promise.all([
		app.message("main", "one", "把记忆里的松木旧稿改成松木新稿"),
		app.message(side, "two", "把记忆里的纸笔旧稿改成纸笔新稿"),
	]);
	const latest = await app.memory();
	assert.deepEqual(
		latest.entries.map(({ text }) => text),
		["松木新稿", "纸笔新稿", "正常的第三条"],
	);
	assert.match(latest.markdown, /> - 这里不是一条记忆/);
	assert.deepEqual(await app.api("/api/memory", { version: original.version, markdown: "# stale" }, 409), {
		kind: "conflict",
		latest,
	});
	const deleted = await app.save(latest.version, latest.markdown.replace("- 正常的第三条\n", ""));
	assert.equal(deleted.forgottenAt, null);
	const forgotten = (await app.api(
		"/api/memory/forget",
		{ version: deleted.version, id: deleted.entries[0].id },
		200,
	)) as Memory;
	assert.deepEqual(
		forgotten.entries.map(({ text }) => text),
		["纸笔新稿"],
	);
	assert(forgotten.forgottenAt);
	assert.doesNotMatch(JSON.stringify(forgotten.changes), /松木|纸笔旧稿|stale/);
	await app.stop();
	const restarted = await start(t, dir);
	assert.deepEqual(await restarted.memory(), forgotten);
	assert.equal(await readFile(join(dir, "MEMORY.md"), "utf8"), forgotten.markdown);
});

test("an interrupted Markdown commit is completed once on restart", async (t) => {
	const dir = await temp(t);
	const app = await start(t, dir);
	const markdown = sectionedMemory("- 已提交但还未换文件", "");
	await app.save((await app.memory()).version, sectionedMemory("- 旧正文", ""));
	await app.stop();
	await writeFile(join(dir, ".MEMORY.md.pending"), markdown, { mode: 0o600 });
	const db = new DatabaseSync(join(dir, "memory.db"));
	db.exec("BEGIN");
	db.prepare("INSERT INTO memory_changes (at, kind, entries) VALUES (?, 'edit', 1)").run(Date.now());
	db.prepare("INSERT INTO memory_commit (hash) VALUES (?)").run(digest(markdown));
	db.exec("COMMIT");
	db.close();
	const restarted = await start(t, dir);
	assert.equal((await restarted.memory()).markdown, markdown);
	assert.equal((await restarted.memory()).changes.length, 2);
	await assert.rejects(readFile(join(dir, ".MEMORY.md.pending")), { code: "ENOENT" });
});

test("the pre-undo database keeps its latest forget timestamp and revision after migration", async (t) => {
	const dir = await temp(t);
	const at = Date.now() - 31 * 86_400_000;
	const db = new DatabaseSync(join(dir, "memory.db"));
	db.exec(`
		CREATE TABLE memory_commit (hash TEXT NOT NULL PRIMARY KEY) STRICT;
		CREATE TABLE memory_changes (
			revision INTEGER PRIMARY KEY, at INTEGER NOT NULL,
			kind TEXT NOT NULL CHECK (kind IN ('remember', 'correct', 'forget', 'edit')),
			source TEXT, entries INTEGER NOT NULL
		) STRICT;
	`);
	db.prepare("INSERT INTO memory_changes VALUES (9, ?, 'forget', '主会话', 1)").run(at);
	db.close();
	const app = await start(t, dir);
	const migrated = await app.memory();
	assert.equal(migrated.forgottenAt, at);
	assert.match(migrated.version, /^9-/);
	assert.deepEqual(migrated.changes, []);
	await app.message("main", "new", "记住新的独立条目");
	const updated = await app.memory();
	assert.equal(updated.changes[0].revision, 10);
	assert.equal(updated.forgottenAt, at);
});

test("ordinary turns can write quietly; a committed write survives stop or failure", async (t) => {
	const app = await start(t, await temp(t));
	const ordinary = await app.message("main", "automatic", "我的项目笔记一直用 Markdown，方便放进 Git");
	assert.equal(ordinary.replies.at(-1)?.text, "普通回复");
	assert.equal((await app.memory()).entries[0].text, "项目笔记使用 Markdown，便于用 Git 管理");
	await app.submit("main", "stop", command({ text: "停止前不提交", evidence: [-1], pause: true }));
	await app.waitLog(/memory-holding main/);
	await app.api("/api/main/stop", { requestId: "stop" }, 202);
	app.send("release main");
	await app.request("main", "stop", "interrupted");
	assert.equal((await app.memory()).entries.length, 1);
	await app.submit("main", "saved-stop", command({ text: "停止后保留", evidence: [-1] }));
	await app.waitLog(/memory-saved main/);
	assert.equal((await app.memory()).entries.at(-1)?.text, "停止后保留");
	await app.api("/api/main/stop", { requestId: "saved-stop" }, 202);
	app.send("release main");
	await app.request("main", "saved-stop", "interrupted");
	await app.submit("main", "fail", command({ text: "失败后保留" }));
	await app.request("main", "fail", "failed");
	assert.deepEqual(
		(await app.memory()).entries.map(({ text }) => text),
		["项目笔记使用 Markdown，便于用 Git 管理", "停止后保留", "失败后保留"],
	);
});

test("daytime chat only writes statements and can confirm an existing inference", async (t) => {
	const app = await start(t, await temp(t));
	const initial = await app.memory();
	const seeded = await app.save(initial.version, sectionedMemory("- 喜欢晨跑", "- 偏好简短回复"));
	const side = await app.create("音乐");
	await app.message("main", "piano", "上周一工作时我主动选了钢琴");
	await app.message("main", "lofi", "上周三工作时我主动选了lofi");

	const text = "工作时可能偏好纯音乐。依据：上周一选钢琴，上周三选 lofi。";
	const kind = "inference";
	assert.equal(await app.write("main", "one", { text, kind, evidence: [0] }), "tool rejected the call");
	assert.equal(await app.write(side, "other", { text, kind, evidence: [0, 1] }), "tool rejected the call");
	assert.deepEqual((await app.memory()).entries, seeded.entries);
	assert.equal(await app.write("main", "confirm", { text: "偏好简短回复", target: 1, evidence: [-1] }), "saved");
	assert.equal((await app.memory()).changes[0].kind, "confirm");
	assert.equal((await app.memory()).entries[1].kind, "statement");
	assert.equal(
		await app.write("main", "overwrite", { text: "偏好简短回复", kind, target: 1, evidence: [0, 1] }),
		"tool rejected the call",
	);
	assert.equal(await app.write("main", "try-forget", { text, operation: "forget" }), "tool rejected the call");
	const raw = await readFile(join(app.dir, "main.jsonl"), "utf8");
	const forgotten = await app.forget(1);
	assert(forgotten.forgottenAt);
	assert(forgotten.changes.every(({ undoEntry }) => undoEntry === null));
	assert.equal(await readFile(join(app.dir, "main.jsonl"), "utf8"), raw);
	assert.equal(await app.write("main", "old", { text, kind, evidence: [0, 1] }), "tool rejected the call");
	assert.equal(await app.write("main", "requested", { text: "工作时偏好人声" }), "saved");
});

test("stale targets are rejected but unrelated entries remain writable", async (t) => {
	const app = await start(t, await temp(t));
	const side = await app.create("整理");
	const first = await app.save((await app.memory()).version, sectionedMemory("- 第一条\n- 第二条", ""));
	await app.submit("main", "stale", command({ text: "过期覆盖", target: 0, pause: true }));
	await app.submit(side, "fresh", command({ text: "第二条已更新", target: 1, pause: true }));
	await app.waitLog(/memory-holding main/);
	await app.waitLog(new RegExp(`memory-holding ${side}`));
	const edited = await app.save(first.version, first.markdown.replace("第一条", "第一条已修改"));
	await app.save(edited.version, first.markdown);
	app.send("release main");
	app.send(`release ${side}`);
	assert.equal((await app.request("main", "stale")).replies.at(-1)?.text, "conflict");
	assert.equal((await app.request(side, "fresh")).replies.at(-1)?.text, "saved");
	assert.deepEqual(
		(await app.memory()).entries.map(({ text }) => text),
		["第一条", "第二条已更新"],
	);
});

test("forget rejects both in-flight and queued automatic evidence from before the cutoff", async (t) => {
	const app = await start(t, await temp(t));
	await app.message("main", "remember", "记住作为忘记目标的条目");
	await app.submit("main", "in-flight", command({ text: "旧证据", evidence: [-1], pause: true }));
	await app.waitLog(/memory-holding main/);
	await app.submit("main", "queued", command({ text: "旧排队证据", evidence: [-1] }));
	await app.forget(0);
	app.send("release main");
	assert.equal((await app.request("main", "in-flight")).replies.at(-1)?.text, "old_evidence");
	assert.equal((await app.request("main", "queued")).replies.at(-1)?.text, "not_seen");
	assert.equal(await app.write("main", "new", { text: "新证据", evidence: [-1] }), "saved");
	assert.deepEqual(
		(await app.memory()).entries.map(({ text }) => text),
		["新证据"],
	);
});

test("undo is selective, persists across restart and expires without changing the file", async (t) => {
	const dir = await temp(t);
	const app = await start(t, dir);
	const body = sectionedMemory("1. 原条目\n   - 嵌套明细\n2. 保留的条目", "");
	await app.save((await app.memory()).version, body);
	await app.message("main", "replace", "把记忆里的原条目改成新条目");
	const changed = await app.memory();
	await app.message("main", "append", "记住我喜欢安静的房间");
	const added = await app.memory();
	const revision = changed.changes[0].revision;
	await app.api("/api/memory/undo", { version: added.version, revision: 1.5 }, 400);
	assert.deepEqual(await app.api("/api/memory/undo", { version: changed.version, revision }, 409), {
		kind: "conflict",
		latest: added,
	});
	await app.stop();
	const restarted = await start(t, dir);
	const undone = (await restarted.api("/api/memory/undo", { version: added.version, revision }, 200)) as Memory;
	assert.deepEqual(
		undone.entries.map(({ text }) => text),
		["原条目\n- 嵌套明细", "保留的条目", "我喜欢安静的房间"],
	);
	assert.match(undone.markdown, /1\. 原条目\n {3}- 嵌套明细/);
	assert.equal(undone.changes[0].kind, "undo");
	await restarted.api("/api/memory/undo", { version: undone.version, revision }, 409);
	const db = new DatabaseSync(join(dir, "memory.db"));
	db.prepare("UPDATE memory_changes SET at = ? WHERE revision = ?").run(
		Date.now() - 31 * 86_400_000,
		added.changes[0].revision,
	);
	db.close();
	const pruned = await restarted.memory();
	assert.equal(pruned.markdown, undone.markdown);
	assert.equal(pruned.version, undone.version);
	assert(!pruned.changes.some((change) => change.revision === added.changes[0].revision));
	assert.deepEqual(
		await restarted.api("/api/memory/undo", { version: pruned.version, revision: added.changes[0].revision }, 409),
		{ kind: "unavailable", latest: pruned },
	);
});

test("long lists still accept explicit saves and enter requests in full", async (t) => {
	const app = await start(t, await temp(t));
	const large = sectionedMemory(
		Array.from({ length: 95 }, (_, n) => `- 工作清单 ${n}：每周复核事项、计划与进度。`).join("\n"),
		"",
	);
	const saved = await app.save((await app.memory()).version, large);
	assert(saved.needsReview);
	await app.message("main", "first", "上周一工作时我主动选了钢琴");
	assert.equal(
		await app.write("main", "second", { text: "工作时可能偏好纯音乐", kind: "inference", evidence: [0, -1] }),
		"tool rejected the call",
	);
	await app.message("main", "explicit", "记住最后一个清单条目");
	const memory = await app.memory();
	assert.equal(memory.entries.length, 96);
	assert(memory.needsReview);
	await app.message("main", "full", "use current list");
	assert.equal(app.calls().at(-1)?.markdown, memory.markdown);
});

test("forget removes an earlier correction's recoverable copy of the forgotten entry", async (t) => {
	const dir = await temp(t);
	const app = await start(t, dir);
	await app.message("main", "original", "记住独立旧记忆");
	await app.message("main", "correct", "把记忆里的独立旧记忆改成独立新记忆");
	const corrected = await app.memory();
	assert.equal(corrected.changes[0].undoEntry, "独立新记忆");
	await app.message("main", "readd", "记住独立旧记忆");
	const forgotten = await app.forget(1);
	assert.deepEqual(
		forgotten.entries.map(({ text }) => text),
		["独立新记忆"],
	);
	assert(forgotten.changes.every(({ undoEntry }) => undoEntry === null));
	const db = new DatabaseSync(join(dir, "memory.db"));
	try {
		assert.deepEqual(db.prepare("SELECT before_raw FROM memory_undo").all(), []);
	} finally {
		db.close();
	}
});

test("daytime statements need a visible user reference and inferences are rejected", async (t) => {
	const app = await start(t, await temp(t));
	const piano = "写代码时用过钢琴曲";
	assert.equal(await app.write("main", "piano", { text: piano, cite: [] }), "insufficient_evidence");
	assert.equal(await app.write("main", "piano-said", { text: piano, evidence: [-1] }), "saved");
	await app.save((await app.memory()).version, sectionedMemory(`- ${piano}`, "- 写代码时可能偏好纯音乐"));
	const inference = "写代码时可能偏好纯音乐。依据：用过钢琴曲，这次选了 lofi。";
	const kind = "inference";
	assert.equal(await app.write("main", "one", { text: inference, kind, cite: [0] }), "tool rejected the call");
	assert.equal(
		await app.write("main", "two", { text: inference, kind, cite: [0], evidence: [-1] }),
		"tool rejected the call",
	);
	assert.equal(
		await app.write("main", "on-inference", { text: "写代码时可能偏好安静", kind, cite: [1], evidence: [-1] }),
		"tool rejected the call",
	);
	assert.equal(
		await app.write("main", "statement-cites-inference", { text: "写代码时喜欢安静", cite: [1] }),
		"inference_evidence",
	);
	assert.equal(await app.write("main", "confirm", { text: "写代码时喜欢纯音乐", target: 1, evidence: [-1] }), "saved");
	const confirmed = await app.memory();
	assert.equal(confirmed.changes[0].kind, "confirm");
	assert.equal(confirmed.entries[1].kind, "statement");
	assert.equal(confirmed.markdown, sectionedMemory(`- ${piano}\n\n- 写代码时喜欢纯音乐`, ""));
	const undone = (await app.api(
		"/api/memory/undo",
		{ version: confirmed.version, revision: confirmed.changes[0].revision },
		200,
	)) as Memory;
	assert.equal(undone.markdown, sectionedMemory(`- ${piano}`, "- 写代码时可能偏好纯音乐"));
});

test("after a forget, new statements still save and forgetting does not cascade", async (t) => {
	const app = await start(t, await temp(t));
	await app.message("main", "piano", "记住写代码时用过钢琴曲");
	await app.message("main", "other", "记住要被忘记的条目");
	await app.forget(1);
	assert.equal(
		await app.write("main", "inference", {
			text: "写代码时可能偏好纯音乐",
			kind: "inference",
			cite: [0],
			evidence: [0],
		}),
		"tool rejected the call",
	);
	await app.message("main", "new", "这周又选了钢琴曲");
	assert.equal(await app.write("main", "kept", { text: "写代码时喜欢钢琴曲", evidence: [-1] }), "saved");
	const forgotten = await app.forget(0);
	assert.deepEqual(
		forgotten.entries.map(({ text }) => text),
		["写代码时喜欢钢琴曲"],
	);
});

test("a manual save keeps entries inside the two sections and a move confirms an inference", async (t) => {
	const app = await start(t, await temp(t));
	const saved = await app.save((await app.memory()).version, sectionedMemory("- 甲", "### 音乐\n\n- 乙"));
	for (const markdown of [`- 节外条目\n\n${saved.markdown}`, "# 长期记忆\n\n## 用户陈述\n\n- 甲\n- 乙\n"]) {
		const rejected = (await app.api("/api/memory", { version: saved.version, markdown }, 422)) as { kind: string };
		assert.equal(rejected.kind, "unsectioned");
	}
	assert.equal((await app.memory()).version, saved.version);
	const moved = await app.save(saved.version, sectionedMemory("- 甲\n- 乙", "### 音乐"));
	assert.equal(moved.changes[0].kind, "confirm");
	assert.deepEqual(
		moved.entries.map(({ kind }) => kind),
		["statement", "statement"],
	);
	const edited = await app.save(moved.version, sectionedMemory("- 甲\n- 丙", "- 丁"));
	assert.equal(edited.changes[0].kind, "edit");
});

test("ordinary requests carry active goal titles; ended goals do not", async (t) => {
	const app = await start(t, await temp(t));
	await app.message("main", "open", "open main");
	const goal = (await app.api("/api/goals", { title: "备战半马-goal-xyz" }, 200)) as { id: string };
	const side = await app.create("读书笔记");
	await app.message(side, "evidence", "读书清单的作者是 history-source-xyz");
	assert.match(app.calls().at(-1)?.context ?? "", /备战半马-goal-xyz/);
	await app.api(`/api/goals/${goal.id}/state`, { state: "ended" }, 200);
	await app.message("main", "after", "next ordinary");
	const after = app.calls().at(-1)?.context ?? "";
	assert.doesNotMatch(after, /备战半马-goal-xyz/);
	assert.match(after, /用户当前没有进行中的目标/);
});

test("leading system prompt stays identical across turns while memory refs use short per-request handles", async (t) => {
	const app = await start(t, await temp(t));
	await app.message("main", "first", "第一条普通消息");
	const firstCall = app.calls().findLast(({ id }) => id === "main");
	assert(firstCall?.system);
	const firstSystem = JSON.parse(firstCall.system) as { sections: Record<string, string> };
	assert.equal(firstSystem.sections.personal_assistant_memory, undefined);
	assert.equal(firstSystem.sections.personal_assistant_memory_refs, undefined);
	assert.equal(firstSystem.sections.personal_assistant_goal_date, undefined);
	assert.equal(firstSystem.sections.personal_assistant_active_goals, undefined);
	assert.doesNotMatch(firstCall.system, /202\d-\d\d-\d\d|用户当前没有进行中的目标|本轮用户消息时间/);
	assert.deepEqual(firstCall.refs, { entries: [], userRefs: [1] });

	await app.message("main", "mem", "记住周末习惯早起跑步");
	await app.api("/api/goals", { title: "备战半马" }, 200);
	await app.message("main", "second", "第二条普通消息");
	const secondCall = app.calls().findLast(({ id }) => id === "main");
	assert.equal(secondCall?.system, firstCall.system);
	assert.deepEqual(secondCall?.refs, {
		entries: [{ ref: "e1", kind: "statement" }],
		userRefs: [1, 2, 3],
	});
	assert.doesNotMatch(secondCall?.context ?? "", /[0-9a-f]{64}/);
	assert.match(secondCall?.context ?? "", /周末习惯早起跑步/);
	assert.match(secondCall?.context ?? "", /备战半马/);

	// Short handle still enforces optimistic concurrency conflict when the entry changes in between.
	assert.equal(await app.write("main", "missing-handle", { text: "新内容", target: 9 }), "not_seen");
	const raw = await readFile(join(app.dir, "main.jsonl"), "utf8");
	assert.doesNotMatch(raw, /personal_assistant_memory|personal_assistant_goal_date|personal_assistant_active_goals/);
});

test("a file from before the sections migrates once and keeps its undo records", async (t) => {
	const dir = await temp(t);
	await (await start(t, dir)).stop();
	const legacy = "# 偏好\n\n- 新条目\n- [推测] 工作时可能偏好纯音乐\n";
	await writeFile(join(dir, "MEMORY.md"), legacy, { mode: 0o600 });
	const db = new DatabaseSync(join(dir, "memory.db"));
	const undo = db.prepare("INSERT INTO memory_undo (revision, entry_id, after_hash, before_raw) VALUES (?, ?, ?, ?)");
	for (const [kind, text, before] of [
		["correct", "新条目", "- 原条目"],
		["infer", "[推测] 工作时可能偏好纯音乐", null],
	] as const) {
		const { lastInsertRowid } = db
			.prepare("INSERT INTO memory_changes (at, kind, source, entries) VALUES (?, ?, '主会话', 1)")
			.run(Date.now(), kind);
		undo.run(lastInsertRowid, `${digest(text)}-1`, digest(`- ${text}`), before);
	}
	db.close();
	const app = await start(t, dir);
	const migrated = await app.memory();
	assert.equal(migrated.markdown, sectionedMemory("### 偏好\n\n- 新条目", "- 工作时可能偏好纯音乐"));
	assert.equal(migrated.changes[0].kind, "migrate");
	assert.deepEqual(
		migrated.changes.flatMap(({ undoEntry }) => (undoEntry === null ? [] : [undoEntry])),
		["工作时可能偏好纯音乐", "新条目"],
	);
	await app.stop();
	const restarted = await start(t, dir);
	assert.deepEqual(await restarted.memory(), migrated);
	const [inferred, corrected] = migrated.changes.filter(({ undoEntry }) => undoEntry !== null);
	const first = (await restarted.api(
		"/api/memory/undo",
		{ version: migrated.version, revision: inferred.revision },
		200,
	)) as Memory;
	const second = (await restarted.api(
		"/api/memory/undo",
		{ version: first.version, revision: corrected.revision },
		200,
	)) as Memory;
	assert.equal(second.markdown, sectionedMemory("### 偏好\n\n- 原条目", ""));
});

test(
	"phone management preserves a conflicting draft and distinguishes forget from undo",
	{ skip: !CHROMIUM },
	async (t) => {
		const app = await start(t, await temp(t));
		const browser = await Browser.start();
		t.after(() => browser.close());
		await browser.setViewport(375, 760);
		await browser.open(app.url);
		await browser.evaluate(
			'document.querySelector("#thread-menu").click(); document.querySelector(".memory-link").click()',
		);
		await browser.waitFor(
			'location.pathname === "/memory" && document.querySelector("#tab-entries")?.getAttribute("aria-selected") === "true"',
			5000,
			"memory entry view",
		);
		assert.equal(await browser.evaluate("Boolean(document.querySelector('a[href=\"/goals\"]'))"), true);
		await browser.evaluate('document.querySelector("#tab-raw").click()');
		await browser.waitFor('Boolean(document.querySelector("#memory-draft"))', 5000, "raw memory editor");
		const draft = sectionedMemory("### 本机草稿\n\n- 每周复核项目进度", "");
		await browser.evaluate('document.querySelector("#memory-draft").select()');
		await browser.insertText(draft);
		await browser.evaluate('document.querySelector("#tab-entries").click()');
		await browser.waitFor('document.querySelector("#discard-switch-dialog")?.open', 5000, "discard switch modal");
		await browser.press("Escape");
		await browser.waitFor('!document.querySelector("#discard-switch-dialog")?.open', 5000, "stayed on raw tab");
		assert.equal(await browser.evaluate('document.querySelector("#memory-draft").value'), draft);
		await app.message("main", "remote", "我做笔记时喜欢纸笔");
		await app.waitMemory(({ entries }) => entries.length === 1);
		await browser.evaluate('document.querySelector("#save-memory").click()');
		await browser.waitFor('Boolean(document.querySelector("#memory-conflict"))', 5000, "version conflict");
		assert.equal(await browser.evaluate('document.querySelector("#memory-draft").value'), draft);
		assert.match(
			await browser.evaluate<string>('document.querySelector("#latest-memory").textContent'),
			/我做笔记时偏好纸笔/,
		);
		await browser.evaluate('document.querySelector("#reviewed-memory").click()');
		assert.equal(await browser.evaluate('document.querySelector("#memory-draft").value'), draft);
		await browser.evaluate('document.querySelector("#memory-draft").select()');
		await browser.insertText(`${draft}- 我做笔记时偏好纸笔\n`);
		await browser.evaluate('document.querySelector("#save-memory").click()');
		await browser.waitFor(
			'document.querySelector("#memory-status")?.textContent === "已保存。"',
			5000,
			"saved draft",
		);
		await browser.evaluate('document.querySelector("#tab-entries").click()');
		await browser.waitFor('document.querySelector(".memory-forget:enabled")', 5000, "entries after save");
		assert.equal(await browser.evaluate('document.querySelector("main").scrollWidth <= innerWidth'), true);
		await browser.evaluate('document.querySelector(".memory-forget").click()');
		assert.equal(await browser.evaluate('document.querySelector("#memory-dialog").open'), true);
		await browser.press("Escape");
		assert.equal((await app.memory()).forgottenAt, null);
		await browser.evaluate('document.querySelector(".memory-forget").click()');
		await browser.waitFor('document.querySelector("#memory-dialog")?.open', 5000, "forget modal reopened");
		await browser.evaluate('document.querySelector("#confirm-memory").click()');
		await browser.waitFor('Boolean(document.querySelector("#forgotten-at"))', 5000, "forgotten timestamp");
		const kept = (await app.memory()).entries;
		assert.deepEqual(
			kept.map(({ text }) => text),
			["我做笔记时偏好纸笔"],
		);
		await app.message("main", "remote-undo", "我工作时喜欢纯音乐");
		await app.waitMemory(({ entries }) => entries.length === 2);
		await browser.open(`${app.url}/memory`);
		await browser.waitFor('document.querySelector(".memory-undo:enabled")', 5000, "undo available");
		assert.equal(await browser.evaluate('document.querySelector(".memory-undo").textContent.includes("撤销")'), true);
		assert.equal(await browser.evaluate('document.querySelector("main").scrollWidth <= innerWidth'), true);
		await browser.evaluate('document.querySelector(".memory-undo").click()');
		await browser.waitFor(
			'document.querySelector("#memory-status")?.textContent.includes("已撤销")',
			5000,
			"undo completed",
		);
		assert.deepEqual((await app.memory()).entries, kept);
		await browser.setViewport(1280, 900);
		assert.equal(await browser.evaluate('document.querySelector("main").scrollWidth <= innerWidth'), true);
		assert.deepEqual(browser.consoleErrors(), []);
	},
);

test("confirming an inference moves it to statements with undo support and works in the browser", async (t) => {
	const dir = await temp(t);
	const app = await start(t, dir);
	const initial = await app.memory();
	const seeded = await app.save(initial.version, sectionedMemory("- 喜欢晨跑", "- 偏好简短回复"));
	const inference = seeded.entries.find((entry) => entry.kind === "inference");
	assert(inference);
	await app.api("/api/memory/confirm", { version: "stale-version", id: inference.id }, 409);
	const confirmed = (await app.api(
		"/api/memory/confirm",
		{ version: seeded.version, id: inference.id },
		200,
	)) as Memory;
	assert.deepEqual(
		confirmed.entries.map(({ text, kind }) => ({ text, kind })),
		[
			{ text: "喜欢晨跑", kind: "statement" },
			{ text: "偏好简短回复", kind: "statement" },
		],
	);
	const confirmChange = confirmed.changes.find(({ kind, undoEntry }) => kind === "confirm" && undoEntry !== null);
	assert(confirmChange);
	const undone = (await app.api(
		"/api/memory/undo",
		{ version: confirmed.version, revision: confirmChange.revision },
		200,
	)) as Memory;
	assert.equal(undone.entries.find(({ text }) => text === "偏好简短回复")?.kind, "inference");
	if (!CHROMIUM) return;
	const browser = await Browser.start();
	t.after(() => browser.close());
	await browser.setViewport(390, 844);
	await browser.open(`${app.url}/memory`);
	await browser.waitFor('document.querySelector(".memory-confirm:enabled")', 5000, "confirm inference button");
	await browser.evaluate('document.querySelector(".memory-confirm").click()');
	await browser.waitFor(
		'document.querySelector("#memory-status")?.textContent === "已转为陈述。" && document.querySelector("#inference-count")?.textContent === "0"',
		5000,
		"inference confirmed in browser",
	);
	assert.equal(await browser.evaluate('document.querySelector("#statement-count")?.textContent'), "2");
	assert.deepEqual(browser.consoleErrors(), []);
});

test("nightly reflection state is available before any chat and keeps its switch across restart", async (t) => {
	const dir = await temp(t);
	const app = await start(t, dir);
	const initial = await app.memory();
	assert.deepEqual(initial.reflection, {
		enabled: true,
		timeZone: "Asia/Shanghai",
		windowStart: "03:30",
		windowEnd: "07:30",
		lastRunAt: null,
		lastStatus: null,
		lastAddedCount: 0,
		lastUpdatedCount: 0,
		lastErrorSummary: null,
	});
	const tasks = (await app.api("/api/tasks", undefined, 200)) as { jobs: unknown[] };
	assert.deepEqual(tasks.jobs, []);
	for (const body of [{ enabled: "off" }, { enabled: 1 }, {}]) {
		await app.put("/api/memory/reflection", body, 400);
	}
	await app.api("/api/memory/reflection", { enabled: false }, 405);
	const off = (await app.put("/api/memory/reflection", { enabled: false }, 200)) as Reflection;
	assert.equal(off.enabled, false);
	assert.equal((await app.memory()).reflection.enabled, false);
	await app.stop();
	const restarted = await start(t, dir);
	assert.equal((await restarted.memory()).reflection.enabled, false);
	const on = (await restarted.put("/api/memory/reflection", { enabled: true }, 200)) as Reflection;
	assert.equal(on.enabled, true);
});

test("nightly reflection status bar shows the switch and every run state without a manual trigger", async (t) => {
	if (!CHROMIUM) return;
	const dir = await temp(t);
	const app = await start(t, dir);
	const browser = await Browser.start();
	t.after(() => browser.close());
	await browser.setViewport(390, 844);
	await browser.open(`${app.url}/memory`);
	await browser.waitFor('Boolean(document.querySelector("#reflection-status"))', 5000, "reflection status bar");
	assert.equal(await browser.evaluate('document.querySelector("#reflection-status")?.textContent'), "尚未运行");
	assert.equal(await browser.evaluate('document.querySelector("#reflection-enabled")?.checked'), true);
	assert.equal(
		await browser.evaluate(
			'[...document.querySelectorAll("button")].some((button) => button.textContent?.includes("立即复盘"))',
		),
		false,
	);
	await browser.evaluate('document.querySelector("#reflection-enabled").click()');
	await browser.waitFor(
		'document.querySelector("#reflection-status")?.textContent === "已关闭"',
		5000,
		"disabled reflection",
	);
	assert.equal((await app.memory()).reflection.enabled, false);
	await browser.open(`${app.url}/memory`);
	await browser.waitFor('Boolean(document.querySelector("#reflection-status"))', 5000, "reloaded status bar");
	assert.equal(await browser.evaluate('document.querySelector("#reflection-enabled")?.checked'), false);
	assert.equal(await browser.evaluate('document.querySelector("#reflection-status")?.textContent'), "已关闭");

	const at = Date.parse("2026-11-30T03:31:00+08:00");
	seedReflection(dir, { status: "succeeded", at, added: 2, updated: 1 });
	await browser.open(`${app.url}/memory`);
	await browser.waitFor('Boolean(document.querySelector("#reflection-status"))', 5000, "success status");
	let summary = await browser.evaluate<string>('document.querySelector("#reflection-status")?.textContent ?? ""');
	assert.match(summary, /新增 2 条/);
	assert.match(summary, /更新 1 条/);
	assert.equal(await browser.evaluate('document.querySelector("#reflection-enabled")?.checked'), true);

	for (const [seed, expected] of [
		[{ status: "skipped_no_new_messages", at }, /无新消息已跳过/],
		[{ status: "skipped_needs_review", at }, /长期记忆需整理/],
		[{ status: "skipped_disabled", at, enabled: false }, /已关闭 · 今日未运行/],
		[{ status: "failed", at, error: "模型调用超时" }, /上次复盘失败：模型调用超时/],
	] as const) {
		seedReflection(dir, seed);
		await browser.open(`${app.url}/memory`);
		await browser.waitFor('Boolean(document.querySelector("#reflection-status"))', 5000, `status ${seed.status}`);
		summary = await browser.evaluate<string>('document.querySelector("#reflection-status")?.textContent ?? ""');
		assert.match(summary, expected);
	}
	assert.equal(await browser.evaluate('document.querySelector("main").scrollWidth <= innerWidth'), true);
	assert.deepEqual(browser.consoleErrors(), []);

	// A failed save rolls the switch back and reports it.
	await app.stop();
	await browser.evaluate('document.querySelector("#reflection-enabled").click()');
	await browser.waitFor(
		'document.querySelector("#reflection-enabled")?.checked === true && document.querySelector("#memory-status")?.textContent.includes("未收到服务器回执")',
		5000,
		"rollback after failed toggle",
	);
});

async function temp(t: TestContext) {
	const path = await mkdtemp(join(tmpdir(), "assistant-memory-"));
	t.after(() => rm(path, { recursive: true, force: true }));
	return path;
}

type Command = {
	text: string;
	kind?: "statement" | "inference";
	target?: number;
	evidence?: number[];
	cite?: number[];
	operation?: string;
	pause?: boolean;
};

function command(input: Command): string {
	return `模拟工具\n${JSON.stringify(input)}`;
}

async function start(t: TestContext, dir: string) {
	const child = spawn(process.execPath, [fixture, dir, "memory"], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
	assert(child.stdout && child.stderr);
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (part) => {
		stdout += part;
	});
	child.stderr.on("data", (part) => {
		stderr += part;
	});
	const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
	const stop = async () => {
		child.kill("SIGKILL");
		await closed;
	};
	t.after(stop);
	const waitLog = async (pattern: RegExp) => {
		const line = await wait(() => stdout.match(pattern), `worker log ${pattern}: ${stderr}`);
		return line;
	};
	const url = `http://127.0.0.1:${(await waitLog(/listening (\d+)/))[1]}`;
	const threadPath = (id: string) => (id === "main" ? "/api/main" : `/api/threads/${id}`);
	const api = async (path: string, body: object | undefined, expected: number) => {
		const response = await fetch(
			`${url}${path}`,
			body
				? {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify(body),
					}
				: undefined,
		);
		assert.equal(response.status, expected, await response.clone().text());
		return (await response.json()) as unknown;
	};
	const submit = (id: string, requestId: string, text: string) =>
		api(`${threadPath(id)}/messages`, { requestId, text }, 202);
	const request = (id: string, requestId: string, status = "completed") =>
		wait(async () => {
			const state = (await api(threadPath(id), undefined, 200)) as { requests: Request[] };
			return state.requests.find((row) => row.requestId === requestId && row.status === status);
		}, `request ${requestId}`);
	const memory = async () => (await api("/api/memory", undefined, 200)) as Memory;
	const put = async (path: string, body: object, expected: number) => {
		const response = await fetch(`${url}${path}`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
		assert.equal(response.status, expected, await response.clone().text());
		return (await response.json()) as unknown;
	};
	return {
		api,
		put,
		dir,
		url,
		stop,
		submit,
		request,
		waitLog,
		send: (message: string) => child.send(message),
		calls: () =>
			stdout
				.slice(0, stdout.lastIndexOf("\n") + 1)
				.split("\n")
				.filter((line) => line.startsWith("memory-call "))
				.map((line) => JSON.parse(line.slice(12)) as ModelCall),
		create: async (title: string) => ((await api("/api/threads", { title }, 201)) as { id: string }).id,
		memory,
		waitMemory: (matches: (state: Memory) => boolean) =>
			wait(async () => {
				const state = await memory();
				return matches(state) ? state : undefined;
			}, "memory update"),
		save: async (version: string, markdown: string) =>
			(await api("/api/memory", { version, markdown }, 200)) as Memory,
		async forget(index: number) {
			const { version, entries } = await memory();
			return (await api("/api/memory/forget", { version, id: entries[index].id }, 200)) as Memory;
		},
		async write(thread: string, requestId: string, input: Command) {
			await submit(thread, requestId, command(input));
			return (await request(thread, requestId)).replies.at(-1)?.text;
		},
		async message(id: string, requestId: string, text: string) {
			await submit(id, requestId, text);
			return request(id, requestId);
		},
	};
}

function seedReflection(
	dir: string,
	seed: {
		status: Reflection["lastStatus"];
		at: number;
		enabled?: boolean;
		added?: number;
		updated?: number;
		error?: string;
	},
): void {
	const db = new DatabaseSync(join(dir, "memory.db"));
	try {
		db.prepare(
			"UPDATE memory_reflection SET enabled = ?, last_status = ?, last_run_at = ?, last_added_count = ?, last_updated_count = ?, last_error_summary = ? WHERE id = 1",
		).run(
			seed.enabled === false ? 0 : 1,
			seed.status,
			seed.at,
			seed.added ?? 0,
			seed.updated ?? 0,
			seed.error ?? null,
		);
	} finally {
		db.close();
	}
}

async function wait<T>(read: () => T | Promise<T>, label: string): Promise<NonNullable<T>> {
	const deadline = Date.now() + 6_000;
	for (;;) {
		const value = await read();
		if (value != null) return value;
		assert(Date.now() < deadline, `timed out waiting for ${label}`);
		await setTimeout(20);
	}
}
