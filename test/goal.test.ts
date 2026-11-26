// Exercises shared goals through the real HTTP service, Pi tools, restart and browser controls.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { GoalStore } from "../src/main-thread/goal-store.ts";
import { Browser, CHROMIUM } from "./browser-support.ts";

type Snapshot = ReturnType<GoalStore["snapshot"]>;
type Proposal = ReturnType<GoalStore["proposals"]>[number];
type Request = { requestId: string; status: string; replies: { text: string }[] };
const fixture = fileURLToPath(new URL("fixtures/side-thread-process.ts", import.meta.url));
const monday = "2026-11-22T16:30:00Z";
const tuesday = "2026-11-23T16:30:00Z";

test("a dated workout reaches training records rather than memory, is shared, and counts in its own week", async (t) => {
	const path = await temp(t);
	const app = await start(t, path);
	const side = await app.create("跑步");
	assert.deepEqual((await app.goals()).goals, []);
	assert.match(await app.record("main", "missing", { activity: "outdoor" }), /MISSING_FIELDS/);
	assert.match(await app.record("main", "invalid", { day: "2026-11-31", activity: "outdoor" }), /INVALID_FACT/);
	assert.match(await app.record("main", "future", { day: "2026-11-25", activity: "outdoor" }), /INVALID_FACT/);
	await app.message("main", "memory", "请记住我平时喜欢在户外跑步");
	assert.match(
		await app.message("main", "run", "帮我记下昨晚七点半在户外跑了五公里。不用设置目标或追踪。"),
		/2026-11-22 19:30/,
	);
	const memory = JSON.stringify(await app.api("/api/memory"));
	assert.match(memory, /我平时喜欢在户外跑步/);
	assert.doesNotMatch(memory, /昨晚七点半/);
	assert.match(await app.record(side, "same", { day: "上周日", time: "19:30", activity: "run" }), /ALREADY_RECORDED/);
	assert.match(await app.record(side, "ambiguous", { day: "上周日", activity: "outdoor" }), /POSSIBLE_DUPLICATE/);
	assert.match(await app.record(side, "morning", { day: "上周日", time: "08:00", activity: "outdoor" }), /已记录/);
	assert.match(
		await app.record("main", "strength", {
			day: "上周日",
			time: "20:00",
			activity: "strength",
			notes: "main-only-source",
		}),
		/已记录/,
	);
	assert.match(
		await app.message(side, "once", "上星期加起来我在外面跑了多少回？"),
		/2026-11-16 至 2026-11-22.*已记录 2 次/,
	);
	assert.match(await app.stats(side, "current", "current"), /2026-11-23 至 2026-11-29.*已记录 0 次/);
	const previous = await app.goals("2026-11-22");
	assert.equal(previous.timeZone, "Asia/Shanghai");
	assert.equal(previous.workouts.length, 3);
	assert.deepEqual(previous.goals, []);
	assert.deepEqual(previous.trackers, []);
	assert.doesNotMatch(await readFile(join(path, "threads", side, "main.jsonl"), "utf8"), /main-only-source/);
	await app.stop();
	const restarted = await start(t, path);
	assert.deepEqual(await restarted.goals("2026-11-22"), previous);
	assert.match(await restarted.message("main", "run", "昨晚七点半我在外面跑了五公里，这次帮我记一下。"), /已记录/);
	assert.deepEqual(await restarted.goals("2026-11-22"), previous);
});

test("changing a tracker recomputes history; pausing it does not pause other trackers or training", async (t) => {
	const app = await start(t, await temp(t));
	await app.record("main", "outdoor", { day: "上周六", time: "08:00", activity: "outdoor" });
	await app.record("main", "treadmill", { day: "昨天", time: "18:00", activity: "treadmill" });
	await app.record("main", "unknown-kind", { day: "昨天", time: "20:00", activity: "run" });
	assert.match(
		await app.manage("main", "vague", { kind: "add_tracker", name: "每周跑步次数", metric: "weekly_runs" }),
		/MISSING_RULE/,
	);
	assert.deepEqual((await app.goals()).trackers, []);
	assert.match(
		await app.manage("main", "add", {
			kind: "add_tracker",
			name: "每周跑步次数",
			metric: "weekly_runs",
			rule: "outdoor",
		}),
		/PENDING_CONFIRMATION/,
	);
	const addProp = (await app.proposals("main")).find(({ requestId }) => requestId === "add");
	assert(addProp);
	assert.deepEqual(await app.decide(addProp.id, "accept"), { state: "accepted" });
	await app.api("/api/goals/trackers", { name: "所有跑步", rule: "all" }, 201);
	const before = await app.goals("2026-11-22");
	assert.deepEqual(
		before.trackers.map(({ count }) => count),
		[1, 3],
	);
	assert.match(
		await app.manage("main", "edit", {
			kind: "edit_tracker",
			trackerId: before.trackers[0].id,
			revision: before.trackers[0].revision,
			rule: "all",
		}),
		/PENDING_CONFIRMATION/,
	);
	const editProp = (await app.proposals("main")).find(({ requestId }) => requestId === "edit");
	assert(editProp);
	assert.deepEqual(await app.decide(editProp.id, "accept"), { state: "accepted" });
	const after = await app.goals("2026-11-22");
	assert.deepEqual(
		after.trackers.map(({ count }) => count),
		[3, 3],
	);
	assert.deepEqual(after.workouts, before.workouts);
	assert.match(
		await app.manage("main", "pause", {
			kind: "set_tracker_state",
			trackerId: after.trackers[0].id,
			revision: after.trackers[0].revision,
			state: "paused",
		}),
		/已暂停/,
	);
	await app.record("main", "mon", { day: "今天", time: "00:15", activity: "outdoor" });
	const paused = await app.call("main", "paused-status", "query", {
		operation: { kind: "tracker_week", trackerId: after.trackers[0].id, week: "current" },
	});
	assert.match(paused, /PAUSED/);
	assert.match(await app.stats("main", "paused-ad-hoc", "current"), /已记录 1 次/);
	assert.deepEqual(
		(await app.goals()).trackers.map(({ count }) => count),
		[null, 1],
	);
	await app.time(tuesday);
	const tracker = `/api/goals/trackers/${after.trackers[0].id}`;
	await app.api(`${tracker}/state`, { state: "active" });
	await app.record("main", "tue", { day: "今天", time: "00:15", activity: "outdoor" });
	const goal = await app.goals();
	assert.deepEqual(
		goal.trackers.map(({ count }) => count),
		[1, 2],
	);
	assert.deepEqual(goal.trackers[0].pausedDays, ["2026-11-23"]);
	assert.equal(goal.trackers[0].paused, false);
	assert.equal(goal.workouts.length, 2);
	await app.api(`${tracker}/rule`, { rule: "treadmill", revision: before.trackers[0].revision }, 409);
	assert.equal((await app.goals()).trackers[0].rule, "all");
});

test("two goals can reference the same tracker and fact without owning them", async (t) => {
	const app = await start(t, await temp(t));
	assert.match(
		await app.manage("main", "habit", { kind: "create_goal", title: "每周跑三次", area: "运动" }),
		/已创建/,
	);
	const habit = (await app.goals()).goals[0];
	const race = (await app.api("/api/goals", { title: "备战半马", area: "运动" })) as { id: string };
	assert.match(
		await app.manage("main", "material", { kind: "save_material", goalId: habit.id, text: "训练笔记" }),
		/已保存/,
	);
	await app.api(`/api/goals/${habit.id}/materials`, { text: "复查资料" });
	await app.record("main", "first", { day: "昨天", time: "08:00", activity: "outdoor" });
	await app.record("main", "second", { day: "昨天", time: "19:00", activity: "treadmill" });
	await app.api("/api/goals/trackers", { name: "每周跑步次数", rule: "all" }, 201);
	const before = await app.goals("2026-11-22");
	const [tracker] = before.trackers;
	const [workout] = before.workouts;
	for (const goalId of [habit.id, race.id]) {
		assert.match(
			await app.manage("main", `tracker-${goalId}`, {
				kind: "set_reference",
				goalId,
				target: { kind: "tracker", id: tracker.id },
				action: "link",
			}),
			/已关联/,
		);
		await app.api(`/api/goals/${goalId}/references`, { kind: "record", id: workout.id, action: "link" });
	}
	assert.match(
		await app.call("main", "specific", "query", {
			operation: {
				kind: "statistics",
				metric: "weekly_runs",
				week: "previous",
				goalId: habit.id,
			},
		}),
		/已记录 1 次/,
	);
	assert.match(await app.stats("main", "overall", "previous"), /已记录 2 次/);
	const linked = await app.goals("2026-11-22");
	assert.deepEqual(
		linked.goals.map(({ trackerIds, recordIds }) => ({ trackerIds, recordIds })),
		[habit, race].map(() => ({ trackerIds: [tracker.id], recordIds: [workout.id] })),
	);
	assert.deepEqual(
		linked.goals[0].materials.map(({ text }) => text),
		["复查资料", "训练笔记"],
	);
	assert.deepEqual(
		await app.api(`/api/goals/${habit.id}/references`, { kind: "record", id: workout.id, action: "link" }),
		{ id: habit.id, changed: false },
	);
	await app.api(`/api/goals/${habit.id}/references`, { kind: "tracker", id: tracker.id, action: "unlink" });
	assert.match(
		await app.manage("main", "end", { kind: "set_goal_state", goalId: habit.id, state: "ended" }),
		/已结束/,
	);
	const after = await app.goals("2026-11-22");
	assert.equal(after.goals.find(({ id }) => id === habit.id)?.state, "ended");
	assert.deepEqual(after.goals.find(({ id }) => id === habit.id)?.trackerIds, []);
	assert.deepEqual(after.goals.find(({ id }) => id === race.id)?.trackerIds, [tracker.id]);
	assert.deepEqual(after.trackers, before.trackers);
	assert.deepEqual(after.workouts, before.workouts);
});

test("Pi suggestions require confirmation, survive restart and cannot overwrite a newer rule", async (t) => {
	const path = await temp(t);
	const app = await start(t, path);
	const side = await app.create("日常运动");
	const suggestion = { kind: "add_tracker", name: "定期跑步", metric: "weekly_runs", rule: "outdoor" };
	assert.match(await app.manage(side, "propose", suggestion, "proposal"), /PENDING_CONFIRMATION/);
	assert.deepEqual((await app.goals()).goals, []);
	assert.deepEqual(await app.proposals("main"), []);
	const [first] = await app.proposals(side);
	assert.equal(first.state, "pending");
	await app.stop();
	const restarted = await start(t, path);
	assert.deepEqual(await restarted.proposals(side), [first]);
	assert.deepEqual(await restarted.decide(first.id, "decline"), { state: "declined" });
	assert.match(await restarted.call(side, "proposal-status", "query", { operation: { kind: "proposals" } }), /已拒绝/);
	assert.doesNotMatch(
		await restarted.call("main", "proposal-scope", "query", { operation: { kind: "proposals" } }),
		/定期跑步/,
	);
	assert.deepEqual((await restarted.goals()).goals, []);
	await restarted.manage(side, "again", suggestion, "proposal");
	const accepted = (await restarted.proposals(side)).find(({ requestId }) => requestId === "again");
	assert(accepted);
	assert.deepEqual(await restarted.decide(accepted.id, "accept"), { state: "accepted" });
	assert.deepEqual((await restarted.goals()).goals, []);
	assert.deepEqual(await restarted.decide(accepted.id, "accept"), { state: "accepted" });
	const [tracker] = (await restarted.goals()).trackers;
	assert.equal(tracker.rule, "outdoor");
	await restarted.manage(
		side,
		"edit",
		{ kind: "edit_tracker", trackerId: tracker.id, revision: tracker.revision, rule: "all" },
		"proposal",
	);
	const edit = (await restarted.proposals(side)).find(({ requestId }) => requestId === "edit");
	assert(edit);
	await restarted.api(`/api/goals/trackers/${tracker.id}/rule`, { rule: "treadmill", revision: tracker.revision });
	assert.deepEqual(await restarted.decide(edit.id, "accept"), { state: "stale" });
	assert.equal((await restarted.goals()).trackers[0].rule, "treadmill");
});

test("one request can save a workout and change a tracker, or keep the workout and ask which tracker", async (t) => {
	const app = await start(t, await temp(t));
	await app.api("/api/goals/trackers", { name: "周跑步", rule: "all" }, 201);
	const request = "把昨晚七点的户外跑记上，再把每周跑步次数改成只算户外跑。";
	assert.match(await app.message("main", "compound", request), /PENDING_CONFIRMATION/);
	const compoundProp = (await app.proposals("main")).find(({ requestId }) => requestId === "compound");
	assert(compoundProp);
	assert.deepEqual(await app.decide(compoundProp.id, "accept"), { state: "accepted" });
	const previous = await app.goals("2026-11-22");
	assert.equal(previous.workouts.length, 1);
	assert.equal(previous.trackers[0].rule, "outdoor");
	await app.api("/api/goals/trackers", { name: "另一个周跑步", rule: "all" }, 201);
	await app.time(tuesday);
	assert.match(await app.message("main", "compound-ambiguous", request), /已记录训练。要修改哪一个追踪项/);
	const current = await app.goals();
	assert.equal(current.workouts.length, 1);
	assert.deepEqual(
		current.trackers.map(({ rule }) => rule),
		["outdoor", "all"],
	);
});

test("migration preserves legacy tracking scope, relationships, pauses, and proposals", async (t) => {
	const path = await temp(t);
	const old = new DatabaseSync(join(path, "goals.db"));
	old.exec(`
		CREATE TABLE goals (id TEXT PRIMARY KEY, area TEXT NOT NULL, area_key TEXT NOT NULL UNIQUE) STRICT;
		CREATE TABLE workouts (id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id), day TEXT NOT NULL,
			time TEXT, activity TEXT NOT NULL, notes TEXT NOT NULL) STRICT;
		CREATE TABLE trackers (id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id), name TEXT NOT NULL,
			name_key TEXT NOT NULL, rule TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, UNIQUE (goal_id, name_key)) STRICT;
		CREATE TABLE tracker_pauses (tracker_id TEXT NOT NULL REFERENCES trackers(id), starts TEXT NOT NULL, ends TEXT,
			PRIMARY KEY (tracker_id, starts)) STRICT;
		CREATE TABLE tracker_proposals (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, request_id TEXT NOT NULL,
			tracker_id TEXT REFERENCES trackers(id), revision INTEGER, name TEXT NOT NULL, rule TEXT NOT NULL,
			state TEXT NOT NULL DEFAULT 'pending', UNIQUE(thread_id, request_id)) STRICT;
		CREATE TABLE goal_materials (seq INTEGER PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id),
			text TEXT NOT NULL, UNIQUE(goal_id, text)) STRICT;
		INSERT INTO goals VALUES ('sport', '运动', '运动');
		INSERT INTO goals VALUES ('other', '健康', '健康');
		INSERT INTO workouts VALUES ('original', 'sport', '2026-11-22', '19:00', 'treadmill', '5 公里');
		INSERT INTO workouts VALUES ('excluded', 'other', '2026-11-22', '18:00', 'outdoor', '旧版未纳入');
		INSERT INTO trackers VALUES ('existing', 'sport', '旧追踪', '旧追踪', 'all', 3);
		INSERT INTO tracker_pauses VALUES ('existing', '2026-11-21', '2026-11-22');
		INSERT INTO tracker_proposals VALUES ('11111111-1111-1111-1111-111111111111', 'main', 'add', NULL, NULL, '旧建议', 'all', 'pending');
		INSERT INTO tracker_proposals VALUES ('22222222-2222-2222-2222-222222222222', 'main', 'edit', 'existing', 2, '旧追踪', 'outdoor', 'declined');
		INSERT INTO goal_materials (goal_id, text) VALUES ('sport', '以前的资料');
	`);
	old.close();
	const app = await start(t, path);
	const migrated = await app.goals("2026-11-22");
	const [original] = migrated.workouts;
	assert.equal(original.id, "original");
	assert.equal(original.revision, 1);
	assert.deepEqual(
		migrated.goals.map(({ title, area, trackerIds, recordIds }) => ({ title, area, trackerIds, recordIds })),
		[
			{ title: "运动", area: "运动", trackerIds: ["existing"], recordIds: ["original"] },
			{ title: "健康", area: "健康", trackerIds: [], recordIds: ["excluded"] },
		],
	);
	assert.equal(migrated.goals[0].materials[0].text, "以前的资料");
	assert.equal(migrated.trackers[0].revision, 3);
	assert.equal(migrated.trackers[0].count, 1);
	assert.deepEqual(migrated.trackers[0].pausedDays, ["2026-11-21"]);
	assert.deepEqual(
		(await app.proposals("main")).map(({ state }) => state),
		["pending", "declined"],
	);
	assert.deepEqual(await app.decide("11111111-1111-1111-1111-111111111111", "accept"), { state: "accepted" });
	await app.api("/api/goals/trackers", { name: "新追踪", rule: "all" }, 201);
	assert.deepEqual(
		(await app.goals("2026-11-22")).trackers.map(({ count }) => count),
		[1, 1, 2],
	);
	assert.match(await app.stats("main", "new-count", "previous"), /已记录 2 次/);
	assert.match(
		await app.call("main", "find", "query", { operation: { kind: "records", start: "昨天", end: "昨天" } }),
		/original/,
	);
	const correct = (requestId: string, fact: object) =>
		app.call("main", requestId, "record", {
			operation: { kind: "correct", recordId: original.id, revision: original.revision, fact },
		});
	assert.match(await correct("fix", { activity: "outdoor" }), /已更正/);
	assert.match(await correct("stale", { notes: "要保留后来的更正" }), /VERSION_CONFLICT/);
	assert.match(await app.message("main", "enters-count", "上星期加起来我在外面跑了多少回？"), /已记录 2 次/);
	await app.record("main", "new-run", { day: "昨天", time: "09:00", activity: "outdoor" });
	const after = await app.goals("2026-11-22");
	assert.deepEqual(after.workouts[0], { ...original, revision: 2, activity: "outdoor" });
	assert.deepEqual(
		after.trackers.map(({ count }) => count),
		[2, 2, 3],
	);
	await app.stop();
	const restarted = await start(t, path);
	assert.deepEqual(await restarted.goals("2026-11-22"), after);
});

test("unsupported metrics do not silently become running and tracker changes require card confirmation", async (t) => {
	const app = await start(t, await temp(t));
	assert.match(
		await app.manage("main", "unsupported", {
			kind: "add_tracker",
			name: "力量训练次数",
			metric: "strength_count",
			rule: "all",
		}),
		/UNSUPPORTED_METRIC/,
	);
	assert.match(
		await app.manage("main", "card-required", {
			kind: "add_tracker",
			name: "每周跑步次数",
			metric: "weekly_runs",
			rule: "all",
		}),
		/PENDING_CONFIRMATION/,
	);
	assert.deepEqual((await app.goals()).trackers, []);
	assert.equal((await app.proposals("main")).length, 1);
	await app.message("main", "plan", "昨天想跑五公里");
	assert.deepEqual((await app.goals()).goals, []);
});

test("goal titles and areas can be edited without changing state or references", async (t) => {
	const dir = await temp(t);
	const app = await start(t, dir);
	const created = (await app.api("/api/goals", { title: "备战半马", area: "运动" })) as { id: string };
	const other = (await app.api("/api/goals", { title: "阅读计划", area: "学习" })) as { id: string };
	await app.api("/api/goals/trackers", { name: "每周跑步", rule: "all" }, 201);
	const initial = await app.goals();
	await app.api(`/api/goals/${created.id}/references`, {
		kind: "tracker",
		id: initial.trackers[0].id,
		action: "link",
	});
	await app.api(`/api/goals/${created.id}/edit`, { title: "", area: null }, 400);
	await app.api(`/api/goals/${created.id}/edit`, { title: "阅读计划", area: "学习" }, 409);
	await app.api(`/api/goals/${created.id}/edit`, { title: "备战半马", area: "运动" }, 200);
	assert.deepEqual(await app.api(`/api/goals/${created.id}/edit`, { title: "半程马拉松", area: "健康" }), {
		id: created.id,
		title: "半程马拉松",
		area: "健康",
		changed: true,
	});
	const after = await app.goals();
	assert.equal(after.goals[0].title, "半程马拉松");
	assert.equal(after.goals[0].area, "健康");
	assert.equal(after.goals[0].state, "active");
	assert.deepEqual(after.goals[0].trackerIds, [initial.trackers[0].id]);
	assert.equal(after.goals[1].title, "阅读计划");
	await app.api(`/api/goals/${other.id}/edit`, { title: "阅读与复盘", area: null }, 200);
	await app.api("/api/goals/00000000-0000-4000-8000-000000000000/edit", { title: "不存在" }, 404);
	await app.stop();
	const restarted = await start(t, dir);
	assert.deepEqual(
		(await restarted.goals()).goals.map(({ title, area }) => ({ title, area })),
		[
			{ title: "半程马拉松", area: "健康" },
			{ title: "阅读与复盘", area: null },
		],
	);
});

test("goal materials can be saved and deleted individually without affecting goal state or links", async (t) => {
	const dir = await temp(t);
	const app = await start(t, dir);
	const created = (await app.api("/api/goals", { title: "备战半马", area: "运动" }, 200)) as { id: string };
	await app.api("/api/goals/trackers", { name: "每周跑步", rule: "all" }, 201);
	const initial = await app.goals();
	await app.api(
		`/api/goals/${created.id}/references`,
		{ kind: "tracker", id: initial.trackers[0].id, action: "link" },
		200,
	);
	await app.api(`/api/goals/${created.id}/materials`, { text: "第 1 份配速计划" }, 200);
	await app.api(`/api/goals/${created.id}/materials`, { text: "第 2 份拉伸清单" }, 200);
	const before = await app.goals();
	assert.equal(before.goals[0].materials.length, 2);
	const first = before.goals[0].materials.find(({ text }) => text === "第 1 份配速计划");
	assert(first);
	await app.api(`/api/goals/${created.id}/materials/delete`, { id: first.id }, 200);
	await app.api(`/api/goals/${created.id}/materials/delete`, { id: first.id }, 404);
	await app.api("/api/goals/00000000-0000-4000-8000-000000000000/materials/delete", { id: 1 }, 404);
	const after = await app.goals();
	assert.deepEqual(
		after.goals[0].materials.map(({ text }) => text),
		["第 2 份拉伸清单"],
	);
	assert.equal(after.goals[0].state, "active");
	assert.deepEqual(after.goals[0].trackerIds, [initial.trackers[0].id]);
	await app.stop();
	const restarted = await start(t, dir);
	assert.deepEqual(
		(await restarted.goals()).goals[0].materials.map(({ text }) => text),
		["第 2 份拉伸清单"],
	);
});

test("a storage failure is reported as an unconfirmed write, not a saved workout", async (t) => {
	const path = await temp(t);
	const app = await start(t, path);
	const db = new DatabaseSync(join(path, "goals.db"));
	db.exec(`CREATE TRIGGER reject_test_workout BEFORE INSERT ON workouts BEGIN
		SELECT RAISE(ABORT, 'test write failure');
	END`);
	db.close();
	const reply = await app.record("main", "failed-write", { day: "昨天", time: "19:00", activity: "outdoor" });
	assert.match(reply, /WRITE_UNCONFIRMED/);
	assert.doesNotMatch(reply, /已记录/);
	assert.match(await app.stats("main", "after-failure", "previous"), /已记录 0 次/);
});

test(
	"narrow browser: confirm a suggestion, view a week and manage its rule",
	{ skip: !CHROMIUM, timeout: 45_000 },
	async (t) => {
		const app = await start(t, await temp(t));
		await app.record("main", "outdoor", { day: "昨天", time: "08:00", activity: "outdoor" });
		await app.record("main", "machine", { day: "昨天", time: "20:00", activity: "treadmill" });
		await app.manage(
			"main",
			"suggest",
			{ kind: "add_tracker", name: "定期跑步", metric: "weekly_runs", rule: "outdoor" },
			"proposal",
		);
		const browser = await Browser.start();
		t.after(() => browser.close());
		await browser.setViewport(375, 760);
		await browser.open(app.url);
		await browser.waitFor('document.querySelector("button[aria-label^=是]")', 5000, "confirmation button");
		await browser.evaluate('document.querySelector("button[aria-label^=是]").click()');
		await browser.waitFor(
			'document.querySelector("#messages").textContent.includes("已应用")',
			5000,
			"accepted suggestion",
		);
		await browser.evaluate(
			'document.querySelector("#thread-menu").click(); document.querySelector(\'a[href="/goals"]\').click()',
		);
		await browser.waitFor(
			'document.querySelector(".goal-count")?.textContent === "已记录 0 次"',
			5000,
			"current week",
		);
		assert.equal(await browser.evaluate('Boolean(document.querySelector("#goals-empty"))'), true);
		assert.equal(await browser.evaluate("Boolean(document.querySelector('a[href=\"/memory\"]'))"), true);
		assert.equal(await browser.evaluate('Boolean(document.querySelector("#open-new-goal"))'), false);
		assert.equal(await browser.evaluate('Boolean(document.querySelector("#open-new-tracker"))'), false);
		await browser.evaluate('document.querySelector("#trackers .entry-row").click()');
		await browser.waitFor('Boolean(document.querySelector("#tracker-detail"))', 5000, "tracker detail");
		await browser.evaluate('document.querySelector("#prev-week").click()');
		await browser.waitFor(
			'document.querySelector(".goal-count")?.textContent === "已记录 1 次"',
			5000,
			"previous week count",
		);
		assert.equal(await browser.evaluate('Boolean(document.querySelector("#current-week"))'), true);
		await browser.evaluate('document.querySelector("button[aria-label^=修改]").click()');
		await browser.waitFor('Boolean(document.querySelector("#edit-tracker-form"))', 5000, "edit rule form");
		await browser.evaluate(`{
			const select = document.querySelector("#edit-tracker-rule");
			const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
			setter.call(select, "all");
			select.dispatchEvent(new Event("change", { bubbles: true }));
		}`);
		await browser.evaluate('document.querySelector("#edit-tracker-form button[type=submit]").click()');
		await browser.waitFor(
			'document.querySelector(".goal-count")?.textContent === "已记录 2 次"',
			5000,
			"recomputed week",
		);
		assert.match(await app.manage("main", "browser-goal", { kind: "create_goal", title: "备战半马" }), /已创建/);
		const createdGoal = (await app.goals()).goals.find(({ title }) => title === "备战半马");
		assert(createdGoal);
		await browser.open("about:blank");
		await browser.open(`${app.url}/goals#/goals/${createdGoal.id}`);
		await browser.waitFor('document.querySelector("#goal-name")?.textContent === "备战半马"', 5000, "goal created");
		await browser.evaluate('document.querySelector("#edit-goal").click()');
		await browser.waitFor('Boolean(document.querySelector("#edit-goal-form"))', 5000, "edit goal form");
		await browser.evaluate('document.querySelector("#edit-goal-title").select()');
		await browser.insertText("备战半程马拉松");
		await browser.evaluate('document.querySelector("#save-goal-edit").click()');
		await browser.waitFor(
			'document.querySelector("#goal-name")?.textContent === "备战半程马拉松"',
			5000,
			"goal edited",
		);
		await browser.evaluate(`{
			const picker = document.querySelector("#reference-tracker-picker");
			const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
			setter.call(picker, picker.options[1].value);
			picker.dispatchEvent(new Event("change", { bubbles: true }));
		}`);
		await browser.evaluate('document.querySelector("#goal-references form button[type=submit]").click()');
		await browser.waitFor(
			'document.querySelector("#goal-references button[aria-label^=解除关联]")',
			5000,
			"tracker linked",
		);
		await browser.evaluate('document.querySelector("#open-new-material").click()');
		await browser.waitFor('Boolean(document.querySelector("#material-form"))', 5000, "new material form");
		await browser.evaluate('document.querySelector("#material-text").focus()');
		await browser.insertText("12 周半马配速计划");
		await browser.evaluate('document.querySelector("#material-form button[type=submit]").click()');
		await browser.waitFor(
			'document.querySelector("#materials")?.textContent.includes("12 周半马配速计划")',
			5000,
			"material added",
		);
		await browser.evaluate('document.querySelector("#materials button[aria-label^=删除资料]").click()');
		await browser.waitFor('document.querySelector("#delete-material-dialog")?.open', 5000, "delete material modal");
		await browser.evaluate('document.querySelector("#confirm-delete-material").click()');
		await browser.waitFor('Boolean(document.querySelector("#materials-empty"))', 5000, "material deleted");
		await browser.evaluate('document.querySelector("#prev-week").click()');
		await browser.waitFor(
			'document.querySelector("#workouts button[aria-label^=关联到目标]")',
			5000,
			"workout link button",
		);
		await browser.evaluate('document.querySelector("#workouts button[aria-label^=关联到目标]").click()');
		await browser.waitFor('document.querySelector("#workouts button[aria-label^=解除关联]")', 5000, "workout linked");
		await browser.evaluate('document.querySelector("#change-goal-state").click()');
		await browser.waitFor(
			'document.querySelector("#goal-state")?.textContent.startsWith("已结束")',
			5000,
			"ended goal",
		);
		assert.equal(await browser.evaluate('document.querySelector(".goal-count").textContent'), "已记录 2 次");
		await browser.evaluate('document.querySelector("#goal-references button[aria-label^=解除关联]").click()');
		await browser.waitFor('document.querySelector("#reference-tracker-picker")', 5000, "tracker unlinked");
		const trackerId = (await app.goals()).trackers[0].id;
		await browser.evaluate(`location.hash = "/trackers/${trackerId}"`);
		await browser.waitFor('Boolean(document.querySelector("#tracker-detail"))', 5000, "tracker detail after unlink");
		await browser.evaluate('document.querySelector("#current-week").click()');
		await browser.waitFor(
			'document.querySelector(".goal-count")?.textContent === "已记录 0 次"',
			5000,
			"current week via button",
		);
		await browser.evaluate('document.querySelector("button[aria-label^=暂停]").click()');
		await browser.waitFor(
			'document.querySelector(".goal-count")?.textContent === "暂停期间"',
			5000,
			"paused, not zero",
		);
		await browser.evaluate('document.querySelector("button[aria-label^=恢复]").click()');
		await browser.waitFor('document.querySelector(".goal-count")?.textContent === "已记录 0 次"', 5000, "resumed");
		assert.equal(await browser.evaluate('document.querySelector("main").scrollWidth <= innerWidth'), true);
		await browser.setViewport(1280, 900);
		assert.equal(await browser.evaluate('document.querySelector("main").scrollWidth <= innerWidth'), true);
		assert.deepEqual(browser.consoleErrors(), []);
	},
);

test("workouts can be edited and deleted via API and browser while recomputing tracker counts", async (t) => {
	const dir = await temp(t);
	const app = await start(t, dir);
	await app.time(tuesday);
	await app.api("/api/goals/trackers", { name: "户外跑周数", rule: "outdoor" }, 201);
	assert.match(
		await app.record("main", "r1", { day: "2026-11-23", time: "19:00", activity: "treadmill", notes: "5km" }),
		/已记录/,
	);
	const before = await app.goals();
	assert.equal(before.trackers[0].count, 0);
	const workout = before.workouts[0];
	assert(workout);
	await app.api(
		`/api/goals/workouts/${workout.id}/edit`,
		{ day: "2026-11-23", time: "19:00", activity: "outdoor", notes: "5km 户外", revision: workout.revision + 1 },
		409,
	);
	await app.api(
		`/api/goals/workouts/${workout.id}/edit`,
		{ day: "2026-11-23", time: "19:30", activity: "outdoor", notes: "5km 户外", revision: workout.revision },
		200,
	);
	const afterEdit = await app.goals();
	assert.equal(afterEdit.trackers[0].count, 1);
	assert.equal(afterEdit.workouts[0].notes, "5km 户外");
	if (CHROMIUM) {
		const browser = await Browser.start();
		t.after(() => browser.close());
		await browser.setViewport(390, 844);
		await browser.open(`${app.url}/goals`);
		await browser.waitFor('document.querySelector("#trackers .entry-row")', 5000, "tracker entry");
		await browser.evaluate('document.querySelector("#trackers .entry-row").click()');
		await browser.waitFor(
			'document.querySelector("#workouts button[aria-label^=编辑训练记录]")',
			5000,
			"edit button",
		);
		await browser.evaluate('document.querySelector("#workouts button[aria-label^=编辑训练记录]").click()');
		await browser.waitFor('document.querySelector("#edit-workout-dialog")?.open', 5000, "edit workout modal");
		await browser.evaluate('document.querySelector("#edit-workout-notes").select()');
		await browser.insertText("6km 轻松跑");
		await browser.evaluate('document.querySelector("#save-workout-edit").click()');
		await browser.waitFor(
			'document.querySelector("#workouts")?.textContent.includes("6km 轻松跑")',
			5000,
			"updated workout note",
		);
		await browser.evaluate('document.querySelector("#workouts button[aria-label^=删除训练记录]").click()');
		await browser.waitFor('document.querySelector("#delete-workout-dialog")?.open', 5000, "delete workout modal");
		await browser.evaluate('document.querySelector("#confirm-delete-workout").click()');
		await browser.waitFor('Boolean(document.querySelector("#workouts-empty"))', 5000, "workout deleted");
		assert.equal(await browser.evaluate('document.querySelector(".goal-count")?.textContent'), "已记录 0 次");
		assert.deepEqual(browser.consoleErrors(), []);
	} else {
		await app.api(`/api/goals/workouts/${workout.id}/delete`, {}, 200);
		assert.equal((await app.goals()).workouts.length, 0);
	}
});

async function temp(t: TestContext) {
	const path = await mkdtemp(join(tmpdir(), "assistant-goals-"));
	t.after(() => rm(path, { recursive: true, force: true }));
	return path;
}

async function start(t: TestContext, dir: string) {
	const child = spawn(process.execPath, [fixture, dir, "goals", monday], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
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
	const address = await wait(
		() => stdout.match(/listening (\d+)/),
		() => `startup: ${stderr}`,
	);
	const url = `http://127.0.0.1:${address[1]}`;
	const api = async (path: string, body?: object, expected = 200) => {
		const response = await fetch(
			`${url}${path}`,
			body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
		);
		assert.equal(response.status, expected, await response.clone().text());
		return (await response.json()) as unknown;
	};
	const directive = "执行本轮目标操作";
	const app = {
		url,
		api,
		stop,
		async time(value: string) {
			child.send(`time ${value}`);
			await wait(
				() => stdout.includes(`time ${value}`) || undefined,
				() => "clock update",
			);
		},
		create: async (title: string) => ((await api("/api/threads", { title }, 201)) as { id: string }).id,
		goals: async (week?: string) => (await api(week ? `/api/goals?week=${week}` : "/api/goals")) as Snapshot,
		proposals: async (thread: string) => (await api(`/api/goals/proposals?thread=${thread}`)) as Proposal[],
		decide: (id: string, decision: "accept" | "decline") => api(`/api/goals/proposals/${id}`, { decision }),
		call(id: string, requestId: string, kind: "query" | "record" | "manage", args: object) {
			return app.message(id, requestId, `${directive}\n${JSON.stringify({ kind, args })}`);
		},
		record(id: string, requestId: string, fact: object) {
			return app.call(id, requestId, "record", { operation: { kind: "add", fact } });
		},
		manage(id: string, requestId: string, operation: object, _mode: "direct" | "proposal" = "direct") {
			return app.call(id, requestId, "manage", {
				operation,
			});
		},
		stats(id: string, requestId: string, week: "current" | "previous") {
			return app.call(id, requestId, "query", { operation: { kind: "statistics", metric: "weekly_runs", week } });
		},
		async message(id: string, requestId: string, text: string) {
			const path = id === "main" ? "/api/main" : `/api/threads/${id}`;
			await api(`${path}/messages`, { requestId, text }, 202);
			const request = await wait(
				async () => {
					const view = (await api(path)) as { requests: Request[] };
					const row = view.requests.find((item) => item.requestId === requestId);
					return row && !["running", "queued"].includes(row.status) ? row : undefined;
				},
				() => `reply ${requestId}: ${stderr}`,
			);
			assert.equal(request.status, "completed", stderr);
			return request.replies.map(({ text }) => text).join("\n");
		},
	};
	return app;
}

async function wait<T>(read: () => T | Promise<T>, label: () => string): Promise<NonNullable<T>> {
	const deadline = Date.now() + 8000;
	for (;;) {
		const value = await read();
		if (value != null) return value;
		assert(Date.now() < deadline, `timed out waiting for ${label()}`);
		await setTimeout(20);
	}
}
