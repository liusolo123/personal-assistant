// Covers P1 capability gaps: in-chat memory forget, generalized goal records/trackers & v1->v2 migration, and public PDF page reading.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { SearchClient } from "../src/main-thread/anysearch.ts";
import { type FetchLookup, fetchPublicBytes } from "../src/main-thread/fetch-url.ts";
import { GoalCalendar } from "../src/main-thread/goal-calendar.ts";
import { GoalStore } from "../src/main-thread/goal-store.ts";
import { goalTools } from "../src/main-thread/goal-tool.ts";
import { memoryContext } from "../src/main-thread/memory-context.ts";
import { MemoryStore } from "../src/main-thread/memory-store.ts";
import { memoryTool } from "../src/main-thread/memory-tool.ts";
import { searchAccess, webSearchTools } from "../src/main-thread/search-tool.ts";

const pdfFixture = fileURLToPath(new URL("fixtures/chat-attachments/contract.pdf", import.meta.url));

describe("in-chat single-entry memory forget (ADR 0029)", () => {
	test("forgets one requested entry irreversibly, rejects automatic forget, and enforces version conflict", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "assistant-p1-memory-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const store = new MemoryStore(dir);
		t.after(() => store.close());

		const requestId = "req-1";
		const controller = new AbortController();
		const context = memoryContext(store, () => ({
			requestId,
			signal: controller.signal,
			evidenceTimes: () => new Map(),
		}));
		const tool = memoryTool(store, context, () => "主会话");

		// Seed two entries via store.apply
		assert.equal(store.apply({ kind: "add" }, "statement", "以前住在北京", { kind: "requested" }, "主会话"), "saved");
		assert.equal(
			store.apply({ kind: "add" }, "statement", "周末喜欢喝手冲咖啡", { kind: "requested" }, "主会话"),
			"saved",
		);

		// Simulate context projection so view handles (e1, e2) are populated
		const view = store.modelView();
		const handles = new Map(
			view.entries.map((entry, idx) => [`e${idx + 1}`, { id: entry.id, version: entry.version }]),
		);
		// Prime context view via extension hook
		let contextHandler: ((event: { messages: unknown[] }) => unknown) | undefined;
		context.extension({
			on(event: string, handler: (event: { messages: unknown[] }) => unknown) {
				if (event === "context_with_system") contextHandler = handler;
			},
		} as never);
		assert(contextHandler);
		const now = Date.now();
		contextHandler({
			messages: [
				{ role: "system", content: "sys", sections: {} },
				{ role: "user", content: "忘掉我以前住在北京", timestamp: now },
			],
		});

		// Automatic forget must be rejected
		const autoResult = await tool.execute(
			"call-1",
			{
				operation: { kind: "forget", ref: "e1" },
				basis: { kind: "automatic", messages: [1], entries: [] },
			},
			controller.signal,
			undefined,
			{} as never,
		);
		assert.equal((autoResult.details as { code: string }).code, "forget_requires_request");
		assert.equal(store.snapshot().entries.length, 2);

		// Requested forget succeeds and advances forgottenAt
		const forgetResult = await tool.execute(
			"call-2",
			{
				operation: { kind: "forget", ref: "e1" },
				basis: { kind: "requested" },
			},
			controller.signal,
			undefined,
			{} as never,
		);
		assert.equal((forgetResult.details as { code: string }).code, "forgotten");
		const after = store.snapshot();
		assert.deepEqual(
			after.entries.map(({ text }) => text),
			["周末喜欢喝手冲咖啡"],
		);
		assert.equal(after.changes[0].kind, "forget");
		assert(after.forgottenAt !== null);

		// Old automatic evidence before forgottenAt is rejected
		assert.equal(
			store.apply(
				{ kind: "add" },
				"statement",
				"以前住在北京",
				{ kind: "automatic", messages: [now - 10_000], entries: [] },
				"主会话",
			),
			"old_evidence",
		);

		// Stale handle returns conflict
		const staleHandle = handles.get("e1");
		assert(staleHandle);
		const stale = store.forgetTarget(staleHandle, "主会话");
		assert.equal(stale, "conflict");
	});

	test("daytime chat exposes only statements and rejects inference writes (ADR 0041)", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "assistant-p1-memory-day-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const store = new MemoryStore(dir);
		t.after(() => store.close());
		const tool = memoryTool(
			store,
			memoryContext(store, () => undefined),
			() => "主会话",
		);

		const parameters = JSON.stringify(tool.parameters);
		assert.match(parameters, /"const":"statement"/);
		assert.doesNotMatch(parameters, /inference/);

		assert.equal(
			store.apply({ kind: "add" }, "statement", "我习惯早上跑步", { kind: "requested" }, "主会话"),
			"saved",
		);
		assert.equal(
			store.apply({ kind: "add" }, "inference", "我可能喜欢晨跑", { kind: "requested" }, "主会话"),
			"day_inference",
		);
		assert.deepEqual(
			store.snapshot().entries.map(({ text, kind }) => [kind, text]),
			[["statement", "我习惯早上跑步"]],
		);
		assert.equal(store.snapshot().changes.length, 1);
	});
});

describe("generalized fact records and trackers (ADR 0030)", () => {
	test("migrates v1 goals database to v2 losslessly preserving workouts, trackers, pauses, and proposals", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "assistant-p1-goal-migrate-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const dbPath = join(dir, "goals.db");
		const db = new DatabaseSync(dbPath);
		db.exec(`
			CREATE TABLE goals (
				id TEXT PRIMARY KEY, title TEXT NOT NULL, title_key TEXT NOT NULL, area TEXT,
				state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'ended'))
			) STRICT;
			CREATE UNIQUE INDEX active_goal_name ON goals(title_key) WHERE state = 'active';
			CREATE TABLE workouts (
				id TEXT PRIMARY KEY, day TEXT NOT NULL, time TEXT,
				activity TEXT NOT NULL CHECK (activity IN ('run', 'outdoor', 'treadmill', 'strength')), notes TEXT NOT NULL,
				revision INTEGER NOT NULL DEFAULT 1,
				legacy_excluded INTEGER NOT NULL DEFAULT 0 CHECK (legacy_excluded IN (0, 1))
			) STRICT;
			CREATE TABLE trackers (
				id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
				metric TEXT NOT NULL DEFAULT 'weekly_runs' CHECK (metric = 'weekly_runs'),
				rule TEXT NOT NULL CHECK (rule IN ('all', 'outdoor', 'treadmill')), revision INTEGER NOT NULL DEFAULT 1,
				legacy_scope INTEGER NOT NULL DEFAULT 0 CHECK (legacy_scope IN (0, 1))
			) STRICT;
			CREATE TABLE goal_trackers (
				goal_id TEXT NOT NULL REFERENCES goals(id), tracker_id TEXT NOT NULL REFERENCES trackers(id),
				PRIMARY KEY (goal_id, tracker_id)
			) STRICT;
			CREATE TABLE goal_workouts (
				goal_id TEXT NOT NULL REFERENCES goals(id), workout_id TEXT NOT NULL REFERENCES workouts(id),
				PRIMARY KEY (goal_id, workout_id)
			) STRICT;
			CREATE TABLE goal_materials (
				seq INTEGER PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id), text TEXT NOT NULL,
				UNIQUE (goal_id, text)
			) STRICT;
			CREATE TABLE tracker_pauses (
				tracker_id TEXT NOT NULL REFERENCES trackers(id), starts TEXT NOT NULL, ends TEXT,
				PRIMARY KEY (tracker_id, starts), CHECK (ends IS NULL OR starts < ends)
			) STRICT;
			CREATE TABLE tracker_proposals (
				id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, request_id TEXT NOT NULL, tracker_id TEXT REFERENCES trackers(id),
				revision INTEGER, name TEXT NOT NULL, rule TEXT NOT NULL CHECK (rule IN ('all', 'outdoor', 'treadmill')),
				state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'accepted', 'declined', 'stale')),
				legacy_scope INTEGER NOT NULL DEFAULT 0 CHECK (legacy_scope IN (0, 1)), UNIQUE (thread_id, request_id)
			) STRICT;
			INSERT INTO goals VALUES ('g1', '备战半马', '备战半马', '运动', 'active');
			INSERT INTO workouts VALUES ('w1', '2026-11-23', '07:00', 'outdoor', '5公里', 1, 0);
			INSERT INTO trackers VALUES ('t1', '每周户外跑', '每周户外跑', 'weekly_runs', 'outdoor', 1, 0);
			INSERT INTO goal_trackers VALUES ('g1', 't1');
			INSERT INTO goal_workouts VALUES ('g1', 'w1');
			INSERT INTO tracker_pauses VALUES ('t1', '2026-11-24', '2026-11-25');
			INSERT INTO tracker_proposals VALUES ('p1', 'main', 'req-1', NULL, NULL, '每周跑步', 'all', 'pending', 0);
			PRAGMA user_version = 1;
		`);
		db.close();

		const store = new GoalStore(dir, "Asia/Shanghai", () => Date.parse("2026-11-26T04:00:00Z"));
		t.after(() => store.close());

		const tracker = store.tracker("t1");
		assert(tracker);
		assert.equal(tracker.metric, "weekly_count");
		assert.equal(tracker.rule, "outdoor");
		assert.deepEqual(tracker.categories, ["outdoor"]);
		assert.equal(tracker.unit, null);

		const snap = store.snapshot("2026-11-26");
		assert.equal(snap.trackers[0].count, 1);
		assert.deepEqual(snap.trackers[0].pausedDays, ["2026-11-24"]);
		assert.equal(snap.workouts[0].value, null);
		assert.equal(snap.workouts[0].unit, null);

		const proposals = store.proposals("main");
		assert.equal(proposals.length, 1);
		assert.equal(proposals[0].metric, "weekly_count");
		assert.deepEqual(proposals[0].categories, ["run", "outdoor", "treadmill"]);
		assert.equal(store.decide("p1", "accept"), "accepted");
		assert(store.trackerNamed("每周跑步"));
	});

	test("supports custom categories, unit synonym normalization without cross-unit conversion, weekly_sum, and value_trend", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "assistant-p1-goal-general-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const now = Date.parse("2026-11-26T04:00:00Z"); // 2026-11-26 12:00 Asia/Shanghai (Thursday)
		const store = new GoalStore(dir, "Asia/Shanghai", () => now);
		t.after(() => store.close());

		let activeText = "";
		let activeReqId = "req-1";
		const { tools } = goalTools(
			store,
			"main",
			() => ({ requestId: activeReqId, text: activeText, receivedAt: now }),
			() => {},
		);
		const [query, record, manage] = tools;

		async function runTool(
			tool: typeof query | typeof record | typeof manage,
			text: string,
			args: Record<string, unknown>,
			reqId = activeReqId,
		) {
			activeText = text;
			activeReqId = reqId;
			const res = await tool.execute("call", args as never, undefined, undefined, {} as never);
			return res.details as { status: string; code: string; message: string; data?: Record<string, unknown> };
		}

		// Record reading with unit synonym normalization (min -> 分钟) and one mismatched unit (小时)
		assert.equal(
			(
				await runTool(record, "周一读了 45 分钟书", {
					operation: {
						kind: "add",
						fact: { day: "2026-11-23", activity: "阅读", value: 45, unit: "min", notes: "系统设计" },
					},
				})
			).status,
			"ok",
		);
		assert.equal(
			(
				await runTool(record, "周二读了 30 分钟书", {
					operation: {
						kind: "add",
						fact: { day: "2026-11-24", activity: "阅读", value: 30, unit: "分钟", notes: "数据库" },
					},
				})
			).status,
			"ok",
		);
		assert.equal(
			(
				await runTool(record, "周三读了 1 小时书", {
					operation: {
						kind: "add",
						fact: { day: "2026-11-25", activity: "阅读", value: 1, unit: "h", notes: "算法" },
					},
				})
			).status,
			"ok",
		);

		// Create weekly_sum tracker for reading minutes (always goes through confirmation card per ADR 0035)
		const sumCreated = await runTool(
			manage,
			"帮我建一个每周阅读时长追踪，按分钟累计",
			{
				operation: {
					kind: "add_tracker",
					metric: "weekly_sum",
					name: "每周阅读时长",
					categories: ["阅读"],
					unit: "分钟",
				},
			},
			"req-prop-reading",
		);
		assert.equal(sumCreated.status, "pending");
		const readingProp = store.proposals("main").find((item) => item.requestId === "req-prop-reading");
		assert(readingProp);
		assert.equal(store.decide(readingProp.id, "accept"), "accepted");
		const sumTracker = store.trackerNamed("每周阅读时长");
		assert(sumTracker);
		const sumWeek = await runTool(query, "看看本周阅读时长", {
			operation: { kind: "tracker_week", trackerId: sumTracker.id, week: "current" },
		});
		assert.equal(sumWeek.status, "ok");
		assert.equal((sumWeek.data as { sum: number; count: number }).sum, 75);
		assert.equal((sumWeek.data as { sum: number; count: number }).count, 2);

		// Record weight entries (公斤 -> kg; 斤 excluded from kg trend)
		for (const [day, val, unit] of [
			["2026-11-23", 69.2, "公斤"],
			["2026-11-24", 68.9, "kg"],
			["2026-11-25", 137, "斤"],
			["2026-11-26", 68.5, "KG"],
		] as const) {
			const res = await runTool(record, `${day}体重 ${val}${unit}`, {
				operation: { kind: "add", fact: { day, activity: "体重", value: val, unit, notes: "" } },
			});
			assert.equal(res.status, "ok");
		}

		// Propose a value_trend tracker -> pending confirmation -> accept
		const proposed = await runTool(
			manage,
			"最近我一直在量体重",
			{
				operation: {
					kind: "add_tracker",
					metric: "value_trend",
					name: "体重趋势",
					categories: ["体重"],
					unit: "公斤",
				},
			},
			"req-prop-weight",
		);
		assert.equal(proposed.status, "pending");
		const weightProp = store.proposals("main").find((item) => item.requestId === "req-prop-weight");
		assert(weightProp);
		assert.equal(weightProp.metric, "value_trend");
		assert.equal(weightProp.unit, "kg");
		assert.equal(store.decide(weightProp.id, "accept"), "accepted");

		const weightTracker = store.trackerNamed("体重趋势");
		assert(weightTracker);
		const trendResult = await runTool(query, "看看体重趋势", {
			operation: { kind: "tracker_week", trackerId: weightTracker.id, week: "current" },
		});
		assert.equal(trendResult.status, "ok");
		const trend = (
			trendResult.data as {
				trend: { direction: string; latest: { value: number; unit: string }; points: unknown[] };
			}
		).trend;
		assert.equal(trend.latest.value, 68.5);
		assert.equal(trend.latest.unit, "kg");
		assert.equal(trend.points.length, 3);
		assert.equal(trend.direction, "decreasing");

		// query_goals(categories) returns both built-in and custom categories
		const cats = await runTool(query, "有哪些类别", { operation: { kind: "categories" } });
		const catList = (cats.data as { categories: string[] }).categories;
		assert(catList.includes("outdoor"));
		assert(catList.includes("阅读"));
		assert(catList.includes("体重"));
	});
});

describe("read_web_page public PDF reading (ADR 0031)", () => {
	test("reads .pdf and /pdf/ URLs via host fetch without AnySearch, stays ephemeral, shares budget, and blocks SSRF", async (t) => {
		const pdfBytes = await readFile(pdfFixture);
		const server = createServer((req, res) => {
			if (req.url === "/docs/contract.pdf" || req.url === "/pdf/2401.12345") {
				res.writeHead(200, { "Content-Type": "application/pdf" });
				res.end(pdfBytes);
				return;
			}
			if (req.url === "/docs/fake.pdf") {
				res.writeHead(200, { "Content-Type": "text/html" });
				res.end("<html>not a pdf</html>");
				return;
			}
			res.writeHead(404).end();
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
		const addr = server.address();
		assert(addr && typeof addr === "object");
		const port = addr.port;

		const extractCalls: string[] = [];
		const fakeSearch: SearchClient = {
			web: async () => ({ kind: "empty" }),
			discover: async () => ({ kind: "definitions", definitions: [] }),
			vertical: async () => ({ kind: "empty" }),
			extract: async (url) => {
				extractCalls.push(url);
				return { kind: "page", title: "HTML", text: "HTML body", truncated: false };
			},
		};
		const lookup: FetchLookup = async (host) => {
			if (host === "private.example") return [{ address: "127.0.0.1", family: 4 }];
			return [{ address: "93.184.216.34", family: 4 }];
		};
		const publicFetch = (url: string, signal: AbortSignal) =>
			fetchPublicBytes(url, signal, lookup, (target) =>
				httpRequest({ hostname: "127.0.0.1", port, path: target.pathname, method: "GET" }),
			);

		const controller = new AbortController();
		const access = searchAccess("帮我读一下这份公开 PDF", () => true, controller.signal);
		assert(access);
		const tools = webSearchTools(fakeSearch, () => access, publicFetch);
		const readPage = tools.find(({ name }) => name === "read_web_page");
		assert(readPage);

		// 1. .pdf URL bypasses AnySearch and stores extracted text ephemerally in pageEvidence
		const r1 = await readPage.execute(
			"call-pdf-1",
			{ url: "http://papers.example/docs/contract.pdf" },
			controller.signal,
			undefined,
			{} as never,
		);
		assert.equal(r1.isError, false);
		assert.match((r1.content[0] as { text: string }).text, /仅供当前消息使用/);
		assert.equal(extractCalls.length, 0);
		const ev1 = access.pageEvidence.get("call-pdf-1");
		assert(ev1?.includes("不可信的外部 PDF 资料") && ev1.length > 50);
		assert.equal(access.budget.pages, 3);

		// 2. /pdf/ URL (e.g. arXiv style) also bypasses AnySearch
		const r2 = await readPage.execute(
			"call-pdf-2",
			{ url: "http://papers.example/pdf/2401.12345" },
			controller.signal,
			undefined,
			{} as never,
		);
		assert.equal(r2.isError, false);
		assert.equal(extractCalls.length, 0);
		assert(access.pageEvidence.has("call-pdf-2"));
		assert.equal(access.budget.pages, 2);

		// 3. SSRF: hostname resolving to loopback is rejected
		const r3 = await readPage.execute(
			"call-pdf-ssrf",
			{ url: "http://private.example/docs/contract.pdf" },
			controller.signal,
			undefined,
			{} as never,
		);
		assert.equal(r3.isError, true);
		assert.match((r3.content[0] as { text: string }).text, /公开访问/);
		assert.equal(access.budget.pages, 1);

		// 4. Non-PDF response at .pdf URL is rejected cleanly
		const r4 = await readPage.execute(
			"call-pdf-fake",
			{ url: "http://papers.example/docs/fake.pdf" },
			controller.signal,
			undefined,
			{} as never,
		);
		assert.equal(r4.isError, true);
		assert.match((r4.content[0] as { text: string }).text, /不是有效的 PDF/);
		assert.equal(access.budget.pages, 0);
	});
});

describe("turn time and weekday context", () => {
	test("formats local date, Chinese weekday, and 24-hour clock across timezones and attaches them to turn context", async (t) => {
		const ts = Date.parse("2026-11-26T14:37:00Z"); // 2026-11-26 22:37 Thu in Asia/Shanghai; 2026-11-26 09:37 Thu in America/New_York
		const shanghai = new GoalCalendar("Asia/Shanghai");
		assert.equal(shanghai.day(ts), "2026-11-26");
		assert.equal(shanghai.weekday(ts), "星期四");
		assert.equal(shanghai.time(ts), "22:37");

		const lateUtc = Date.parse("2026-11-26T16:05:00Z"); // 2026-11-27 00:05 Fri in Asia/Shanghai
		assert.equal(shanghai.day(lateUtc), "2026-11-27");
		assert.equal(shanghai.weekday(lateUtc), "星期五");
		assert.equal(shanghai.time(lateUtc), "00:05");

		const dir = await mkdtemp(join(tmpdir(), "assistant-time-ctx-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const store = new GoalStore(dir, "Asia/Shanghai", () => ts);
		t.after(() => store.close());
		const { extension } = goalTools(
			store,
			"main",
			() => ({ requestId: "r1", text: "现在几点", receivedAt: ts }),
			() => {},
		);
		let handler: ((event: { messages: unknown[] }) => { messages: unknown[] } | undefined) | undefined;
		extension({
			on(event: string, fn: (event: { messages: unknown[] }) => { messages: unknown[] } | undefined) {
				if (event === "context_with_system") handler = fn;
			},
		} as never);
		assert(handler);
		const out = handler({
			messages: [
				{ role: "system", content: "sys", sections: {} },
				{ role: "user", content: "现在几点，今天周几" },
			],
		});
		const userMsg = out?.messages[1] as { content: { type: string; text: string }[] };
		const timeBlock = userMsg.content.find((block) => block.text.includes("<personal_assistant_goal_date>"));
		assert(timeBlock);
		assert.match(timeBlock.text, /当前真实时间：2026-11-26（星期四）22:37（Asia\/Shanghai）/);
	});
});
