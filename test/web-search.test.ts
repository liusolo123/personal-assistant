// Verifies owner search on the existing chat, event stream, and history routes.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getCurrentTools,
	InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { anySearch, configuredSearch } from "../src/main-thread/anysearch.ts";
import { listenMainThread } from "../src/main-thread/http.ts";
import { openPiSession } from "../src/main-thread/pi-session.ts";
import { listenSharedWeb } from "../src/main-thread/shared-web.ts";
import { SharedWebAuthStore } from "../src/main-thread/shared-web-auth-store.ts";
import { ThreadDirectory } from "../src/main-thread/thread-directory.ts";
import { WebAuth } from "../src/main-thread/web-auth.ts";
import { WebAuthStore } from "../src/main-thread/web-auth-store.ts";

const origin = "https://assistant.example";
const key = "test-anysearch-key";
const source = "https://weather.example/today";
const citation = `[气象来源](${source})`;
const privateEmail = "private@example.test";
const rawMarker = "RAW_UPSTREAM_BODY_DO_NOT_KEEP";
const secretSnippet = "当日气象摘要。";
const pageMarker = "EXTRACTED_PAGE_BODY_ONLY_IN_CURRENT_CONTEXT";
const pageRequest = `读取网页：${source}#details`;
const pageFollowup = "重新读取上一条链接";
const offlinePageRequest = "不要联网，测试网页正文读取";
const secondPage = "https://link-only.example/";
const thirdPage = "https://weather.example/overview";
const fourthPage = "https://weather.example/details";
const fifthPage = "https://weather.example/extra";
const pdfPage = "https://weather.example/report.pdf";
const rejectedPageUrls = [
	pdfPage,
	"https://weather.example/report%2EPDF",
	"file:///report.html",
	"/report.html",
	"https://user:password@weather.example/",
	"http://127.0.0.1/",
	"http://[::1]/",
	"http://localhost/",
	"http://server.internal/",
];
const readPage = (url: string) => fauxToolCall("read_web_page", { url });
const pagePlans = new Map([
	[
		pageRequest,
		[
			[readPage(`${source}#details`)],
			...rejectedPageUrls.map((url) => [readPage(url)]),
			[readPage("https://WEATHER.example:443/today#other")],
			[readPage(secondPage)],
			[readPage(thirdPage)],
			[readPage(fourthPage)],
			[readPage(fifthPage)],
		],
	],
	[pageFollowup, [[readPage(source)]]],
	[offlinePageRequest, [[readPage(source)]]],
]);
const weatherRequest = `我邮箱是 ${privateEmail}，上网查一下北京天气`;
const publicQuery = "password: reset documentation";
const oldHeld = "旧查询等待";
const stopHeld = "主会话等待";
const sideHeld = "旁聊等待";
const paperQuery = "城市热岛研究";
const paperSource = "https://papers.example/heat-islands";
const discoverPapers = fauxToolCall("search_directory", { domain: "academic" });
const searchPapers = fauxToolCall("vertical_search", {
	query: paperQuery,
	tag: "academic.paper",
	params: { year: "2025" },
});
const fallbackPapers = fauxToolCall("web_search", { query: paperQuery });
const verticalPlans = new Map([
	[
		"只查学术来源：城市热岛",
		[
			[fauxToolCall("vertical_search", { query: paperQuery, tag: "academic.paper", params: {} })],
			[discoverPapers],
			[fauxToolCall("search_directory", { domain: "academic" })],
			[fauxToolCall("vertical_search", { query: paperQuery, tag: "academic.unknown", params: {} })],
			[fauxToolCall("vertical_search", { query: paperQuery, tag: "academic.paper", params: { guessed: "2025" } })],
			[fauxToolCall("vertical_search", { query: paperQuery, tag: "academic.paper", params: {} })],
			[searchPapers],
		],
	],
	["只查学术来源：限定失败测试", [[discoverPapers], [searchPapers]]],
	[
		"优先学术来源：降级测试",
		[
			[discoverPapers],
			[searchPapers],
			[fallbackPapers],
			[fauxToolCall("web_search_batch", { queries: ["超限甲", "超限乙"] })],
		],
	],
	["优先学术来源：目录失败测试", [[discoverPapers], [fallbackPapers]]],
	["只查学术来源：目录失败测试", [[discoverPapers]]],
	[
		"分别查专利和商标；不要理解为仅查询专利。",
		[
			[fauxToolCall("search_directory", { domain: "ip" })],
			[fauxToolCall("vertical_search", { query: paperQuery, tag: "ip.trademark", params: {} })],
			[fauxToolCall("vertical_search", { query: paperQuery, tag: "ip.patent", params: {} })],
		],
	],
]);
const batchTopics = ["北京气象", "超时", "上海气象"];
const batchRequest = `我的邮箱是 ${privateEmail}，分别查三个气象主题`;
const batchPlans: Record<string, { calls: (string | string[])[]; next?: string[] }> = {
	[batchRequest]: { calls: [batchTopics], next: batchTopics },
	混合单条和批量: {
		calls: ["单条一", "单条二", "单条三", "单条四", ["不能发出甲", "不能发出乙", "不能发出丙"]],
		next: ["批量甲", "批量乙"],
	},
	三个并行批次: {
		calls: [["批次一甲", "批次一乙"], ["批次二甲", "批次二乙"], ["批次三甲", "批次三乙"], "批次外查询"],
	},
	批量包含非法项: { calls: [["不应发出的合法项", "   "]], next: batchTopics },
	"不联网，测试批量搜索": { calls: [batchTopics] },
};

const batchItems = Type.Array(
	Type.Union([
		Type.Object({
			query: Type.String(),
			status: Type.Literal("sources"),
			sources: Type.Array(Type.Object({ title: Type.String(), url: Type.String(), snippet: Type.String() })),
		}),
		Type.Object({
			query: Type.String(),
			status: Type.Union([Type.Literal("empty"), Type.Literal("failed")]),
			reason: Type.String(),
		}),
	]),
);
const plan: Record<string, string[]> = {
	[weatherRequest]: ["北京天气"],
	"今天上海天气怎么样？": ["上海 今日 天气"],
	帮我上网查四个主题: ["甲", "乙", "丙", "丁"],
	帮我上网查七个主题: ["甲", "乙", "丙", "丁", "戊", "己", "庚"],
	"不联网，告诉我今天的天气": ["不能发出的查询"],
	"这次请查普通网页；「只查学术来源」不是本条要求。": ["公开气象资料"],
	查一下公开的密码重置文档: [publicQuery],
	提交无效搜索词: ["   ", "两行\n搜索词"],
	查一下空结果: ["空结果"],
	查一下鉴权失败: ["鉴权失败", "不得重试"],
	查一下限流: ["限流", "不得重试"],
	查一下额度用尽: ["额度用尽", "不得重试"],
	查一下超时: ["超时", "换词重试"],
	查一下上游408: ["上游408", "换词重试"],
	查一下上游504: ["上游504", "换词重试"],
	查一下跳转: ["跳转"],
	上网查内部未分类词: ["未分类词"],
	先查旧主题: [oldHeld, "旧查询二", oldHeld],
	改查新主题: [oldHeld, "新查询二", "新查询三", "新查询四", "新查询五"],
	主会话慢搜索: [stopHeld, "停止后不能发出"],
	旁聊慢搜索: [sideHeld],
	"改成不联网，只用现有结果": ["不能发出的查询"],
};

test("search sends only public keywords, streams citations, and preserves citations in history", async (t) => {
	const app = await start(t);
	const side = await app.request("/api/threads", { title: "气象" });
	assert.equal(side.status, 201);
	const created = await side.json();
	assert(created && typeof created === "object" && "id" in created && typeof created.id === "string");
	const { id } = created;
	const main = await app.chat("/api/main", weatherRequest);
	const other = await app.chat(`/api/threads/${id}`, "今天上海天气怎么样？");
	for (const { streamed, history } of [main, other]) {
		assert.match(streamed, /event: delta/);
		assert(history.includes(citation));
		assert(!history.includes(rawMarker));
	}
	assert.deepEqual(
		app.calls,
		["北京天气", "上海 今日 天气"].map((query) => ({ query, auth: `Bearer ${key}` })),
	);
	for (const path of [join(app.dataDir, "main.jsonl"), join(app.dataDir, "threads", id, "main.jsonl")]) {
		const saved = await readFile(path, "utf8");
		assert(saved.includes(citation));
		assert(!saved.includes(rawMarker));
		assert(!saved.includes("javascript:"));
	}
	assert.doesNotMatch(app.logs(), /北京天气|上海 今日|private@example|RAW_UPSTREAM|test-anysearch-key/);
});

test("the shared entrance authorizes search through private sockets", async (t) => {
	const app = await start(t, { mode: "shared" });
	const side = await app.request("/api/threads", { title: "共享旁聊" });
	assert.equal(side.status, 201);
	const created = await side.json();
	assert(created && typeof created === "object" && "id" in created && typeof created.id === "string");
	for (const [path, text] of [
		["/api/main", weatherRequest],
		[`/api/threads/${created.id}`, "今天上海天气怎么样？"],
	] as const) {
		const { history } = await app.chat(path, text);
		assert(history.includes(citation));
		assert(!history.includes("未授权公开网页搜索"));
	}
	assert.deepEqual(
		app.calls.map(({ query }) => query),
		["北京天气", "上海 今日 天气"],
	);
});

test("permission, no-network, and the six-query budget gate outbound calls", async (t) => {
	const app = await start(t);
	const guest = await app.request("/api/main/messages", { requestId: "guest", text: "今天上海天气怎么样？" }, "guest");
	assert.equal(guest.status, 401);
	const main = await app.directory.thread("main");
	assert(main);
	const completed = new Promise<void>((resolve) => {
		const unsubscribe = main.subscribe((event) => {
			if (event.type === "request" && event.data.requestId === "background" && event.data.status === "completed") {
				unsubscribe();
				resolve();
			}
		});
	});
	assert(main.accept("background", "今天上海天气怎么样？"));
	await completed;
	for (const text of [
		"你好",
		"改写：今天上海天气怎么样？",
		"总结：今天上海气象台发布了天气预报。",
		"不联网，告诉我今天的天气",
	]) {
		await app.chat("/api/main", text);
	}
	assert.deepEqual(app.calls, []);
	await app.chat("/api/main", "帮我上网查四个主题");
	const limited = await app.chat("/api/main", "帮我上网查七个主题");
	assert.match(limited.history, /预算已用完.*未查项/);
	await app.chat("/api/main", "上网查内部未分类词");
	await app.chat("/api/main", "帮我上网查四个主题");
	const queries = app.calls.map(({ query }) => query);
	assert.deepEqual(queries.slice(0, 4).sort(), ["甲", "乙", "丙", "丁"].sort());
	assert.deepEqual(queries.slice(4, 10).sort(), ["甲", "乙", "丙", "丁", "戊", "己"].sort());
	assert.deepEqual(queries.slice(10, 11), ["未分类词"]);
	assert.deepEqual(queries.slice(11).sort(), ["甲", "乙", "丙", "丁"].sort());
});

test("valid model queries are not filtered by keyword, while malformed queries are rejected", async (t) => {
	const app = await start(t);
	const invalid = await app.chat("/api/main", "提交无效搜索词");
	assert.match(invalid.history, /搜索词不能为空或包含控制字符/);
	assert.deepEqual(app.calls, []);
	await app.chat("/api/main", "查一下公开的密码重置文档");
	assert.deepEqual(app.calls, [{ query: publicQuery, auth: `Bearer ${key}` }]);
});

test("source wording in user text does not block the model's web search", async (t) => {
	const app = await start(t);
	const { history } = await app.chat("/api/main", "这次请查普通网页；「只查学术来源」不是本条要求。");
	assert(history.includes(citation));
	assert.deepEqual(
		app.calls.map(({ query }) => query),
		["公开气象资料"],
	);
});

test("provider failures follow per-category retry rules without redirects or fabricated links", async (t) => {
	const app = await start(t);
	const empty = await app.chat("/api/main", "查一下空结果");
	assert(empty.history.includes("未找到可引用的结果"));
	assert(!empty.history.includes("https://"));
	for (const [query, message] of [
		["鉴权失败", "网页搜索鉴权失败"],
		["限流", "网页搜索被限流"],
		["额度用尽", "网页搜索额度耗尽"],
	]) {
		const result = await app.chat("/api/main", `查一下${query}`);
		assert(result.history.includes(message));
		assert(result.history.includes("本条消息搜索已停用"));
		assert(result.history.includes("此前失败，不再发送查询"));
		assert(!result.history.includes("https://"));
	}
	for (const query of ["超时", "上游408", "上游504"]) {
		const result = await app.chat("/api/main", `查一下${query}`);
		assert(result.history.includes("网页搜索超时"));
		assert(result.history.includes("可换关键词重试"));
		assert(result.history.includes(citation));
	}
	const redirect = await app.chat("/api/main", "查一下跳转");
	assert(redirect.history.includes("网页搜索服务暂不可用"));
	assert(!redirect.history.includes("https://"));
	assert.deepEqual(
		app.calls.map(({ query }) => query),
		[
			"空结果",
			"鉴权失败",
			"限流",
			"额度用尽",
			"超时",
			"换词重试",
			"上游408",
			"换词重试",
			"上游504",
			"换词重试",
			"跳转",
		],
	);
	for (const error of ["auth", "rate-limit", "quota", "timeout", "upstream"]) assert(app.logs().includes(error));
	assert.match(app.logs(), /"error":"timeout","timeoutSource":"local"/);
	assert.match(app.logs(), /"error":"timeout","timeoutSource":"upstream","status":408/);
	assert.match(app.logs(), /"error":"timeout","timeoutSource":"upstream","status":504/);
	assert.doesNotMatch(app.logs(), /上游408|上游504|RAW_UPSTREAM_BODY|test-anysearch-key/);
});

test("disabled or incomplete configuration leaves ordinary chat available", async (t) => {
	for (const env of [{ ANYSEARCH_API_KEY: key }, { ASSISTANT_WEB_SEARCH: "1" }]) {
		const search = configuredSearch(env);
		assert.equal(search, undefined);
		const app = await start(t, { mode: "disabled" });
		const result = await app.chat("/api/main", "今天上海天气怎么样？");
		assert.match(result.history, /普通回复/);
		assert.deepEqual(app.calls, []);
	}
});

test("batch search keeps both successful citations, labels the timeout, and rejects an identical retry", async (t) => {
	const app = await start(t);
	const created = await app.request("/api/threads", { title: "批量搜索" });
	assert.equal(created.status, 201);
	const side = await created.json();
	assert(side && typeof side === "object" && "id" in side && typeof side.id === "string");
	for (const path of ["/api/main", `/api/threads/${side.id}`]) {
		const { streamed, history } = await app.chat(path, batchRequest);
		assert.match(streamed, /event: delta/);
		assert(history.includes("北京气象：[天气](https://weather.example/beijing)"));
		assert(history.includes("上海气象：[天气](https://weather.example/shanghai)"));
		assert(history.includes("未查到：超时（超时）"));
		assert(history.includes("与本批或已发出的查询重复"));
		assert(!history.includes(privateEmail));
		assert(!history.includes(rawMarker));
	}
	assert.deepEqual(app.calls.map(({ query }) => query).sort(), [...batchTopics, ...batchTopics].sort());
	assert.doesNotMatch(app.logs(), /北京气象|上海气象|private@example|RAW_UPSTREAM|test-anysearch-key/);
});

test("a rejected batch spends nothing and parallel single and batch calls share the same budget", async (t) => {
	const app = await start(t);
	const mixed = await app.chat("/api/main", "混合单条和批量");
	assert.match(mixed.history, /预算已用完或不足，没有发送本次查询/);
	assert.deepEqual(
		app.calls.map(({ query }) => query).sort(),
		["单条一", "单条二", "单条三", "单条四", "批量甲", "批量乙"].sort(),
	);
	const parallel = await app.chat("/api/main", "三个并行批次");
	assert.match(parallel.history, /预算已用完或不足，没有发送本次查询/);
	assert.deepEqual(
		app.calls
			.slice(6)
			.map(({ query }) => query)
			.sort(),
		["批次一甲", "批次一乙", "批次二甲", "批次二乙", "批次三甲", "批次三乙"].sort(),
	);
	const invalid = await app.chat("/api/main", "批量包含非法项");
	assert.match(invalid.history, /第 2 项搜索词不能为空或包含控制字符/);
	assert.deepEqual(
		app.calls
			.slice(12)
			.map(({ query }) => query)
			.sort(),
		[...batchTopics].sort(),
	);
	const offline = await app.chat("/api/main", "不联网，测试批量搜索");
	assert.match(offline.history, /未授权公开网页搜索/);
	assert.equal(
		(await app.request("/api/main/messages", { requestId: "batch-guest", text: batchRequest }, "guest")).status,
		401,
	);
	assert.equal(app.calls.length, 15);
});

test("a queued insertion leaves the old budget intact; delivery replaces it without carrying a balance", async (t) => {
	const app = await start(t, { hold: [oldHeld] });
	const path = "/api/main";
	const stream = await app.events(path);
	assert.equal((await app.request(`${path}/messages`, { requestId: "budget", text: "先查旧主题" })).status, 202);
	await app.held(oldHeld).started;
	assert.equal(
		(await app.request(`${path}/insert`, { requestId: "budget", insertId: "change", text: "改查新主题" })).status,
		202,
	);
	await stream.until(/"insertId":"change"[^}]*"status":"pending"/);
	assert.deepEqual(
		app.calls.map(({ query }) => query),
		[oldHeld],
	);
	app.held(oldHeld).release();
	assert.equal(await app.held(oldHeld).outcome, "finished");
	await stream.until(/"insertId":"change"[^}]*"status":"delivered"/);
	const completed = await stream.until(/"requestId":"budget".*"status":"completed"/);
	assert.doesNotMatch(completed, /预算已用完/);
	assert.deepEqual(
		app.calls.map(({ query }) => query),
		[oldHeld, "旧查询二", oldHeld, "新查询二", "新查询三", "新查询四", "新查询五"],
	);
});

test("a delivered no-network insertion prevents further searches without cancelling old calls", async (t) => {
	const app = await start(t, { hold: [oldHeld] });
	const path = "/api/main";
	const stream = await app.events(path);
	assert.equal((await app.request(`${path}/messages`, { requestId: "offline", text: "先查旧主题" })).status, 202);
	await app.held(oldHeld).started;
	assert.equal(
		(
			await app.request(`${path}/insert`, {
				requestId: "offline",
				insertId: "offline-change",
				text: "改成不联网，只用现有结果",
			})
		).status,
		202,
	);
	await stream.until(/"insertId":"offline-change"[^}]*"status":"pending"/);
	app.held(oldHeld).release();
	assert.equal(await app.held(oldHeld).outcome, "finished");
	const completed = await stream.until(/"requestId":"offline".*"status":"completed"/);
	assert.match(completed, /"insertId":"offline-change"[^}]*"status":"delivered"/);
	assert.match(completed, /未授权公开网页搜索/);
	assert.deepEqual(
		app.calls.map(({ query }) => query),
		[oldHeld, "旧查询二"],
	);
});

test("stop cancels the active search and prevents queued calls without interrupting a side thread", async (t) => {
	const app = await start(t, { hold: [stopHeld, sideHeld] });
	const created = await app.request("/api/threads", { title: "旁聊搜索" });
	assert.equal(created.status, 201);
	const side = await created.json();
	assert(side && typeof side === "object" && "id" in side && typeof side.id === "string");
	const sidePath = `/api/threads/${side.id}`;
	const mainStream = await app.events("/api/main");
	const sideStream = await app.events(sidePath);
	assert.equal((await app.request("/api/main/messages", { requestId: "stop", text: "主会话慢搜索" })).status, 202);
	await app.held(stopHeld).started;
	assert.equal((await app.request(`${sidePath}/messages`, { requestId: "keep", text: "旁聊慢搜索" })).status, 202);
	await app.held(sideHeld).started;
	assert.equal((await app.request("/api/main/stop", { requestId: "stop" })).status, 202);
	await mainStream.until(/^event: stopping\n.*"requestId":"stop"/);
	assert.equal(await app.held(stopHeld).outcome, "cancelled");
	await mainStream.until(/"requestId":"stop".*"status":"interrupted"/);
	app.held(sideHeld).release();
	assert.equal(await app.held(sideHeld).outcome, "finished");
	const completed = await sideStream.until(/"requestId":"keep".*"status":"completed"/);
	assert(completed.includes(citation));
	assert.deepEqual(
		app.calls.map(({ query }) => query),
		[stopHeld, sideHeld],
	);
	assert.match(app.logs(), /"error":"stopped"/);
});

test("vertical search requires the current directory, validates parameters, and preserves academic citations", async (t) => {
	const app = await start(t);
	const { history } = await app.chat("/api/main", "只查学术来源：城市热岛");
	assert.match(history, /请先查询目录/);
	assert.match(history, /垂类目录查询预算已用完/);
	assert.match(history, /请只填写目录定义的参数/);
	assert.match(history, /按目录定义填写必填参数/);
	assert(history.includes(`[气象来源](${paperSource})`));
	assert(!history.includes(rawMarker));
	assert.deepEqual(app.directoryCalls, ["academic"]);
	assert.deepEqual(
		app.calls.map(({ query }) => query),
		[paperQuery],
	);
	assert.deepEqual(app.verticalCalls, [{ query: paperQuery, tag: "academic.paper", params: { year: "2025" } }]);
	assert.doesNotMatch(await readFile(join(app.dataDir, "main.jsonl"), "utf8"), /RAW_UPSTREAM_BODY_DO_NOT_KEEP/);
	assert.doesNotMatch(app.logs(), /城市热岛研究|RAW_UPSTREAM_BODY_DO_NOT_KEEP|test-anysearch-key/);
});

test("the model can use both discovered IP categories despite patent-only wording in user text", async (t) => {
	const app = await start(t);
	await app.chat("/api/main", "分别查专利和商标；不要理解为仅查询专利。");
	assert.deepEqual(app.directoryCalls, ["ip"]);
	assert.deepEqual(app.verticalCalls, [
		{ query: paperQuery, tag: "ip.trademark", params: {} },
		{ query: paperQuery, tag: "ip.patent", params: {} },
	]);
	assert.equal(app.calls.length, 2);
});

test("vertical failure gives source guidance and a model-directed fallback shares the budget", async (t) => {
	for (const failure of ["directory", "vertical"] as const) {
		const app = await start(t, { fail: failure });
		const strictText = failure === "directory" ? "只查学术来源：目录失败测试" : "只查学术来源：限定失败测试";
		const strict = await app.chat("/api/main", strictText);
		assert.match(strict.history, /有硬性来源限制时请说明未查到，不改查普通网页/);
		assert(!strict.history.includes(source));
		assert.equal(app.calls.length, failure === "directory" ? 0 : 1);
		const openText = failure === "directory" ? "优先学术来源：目录失败测试" : "优先学术来源：降级测试";
		const open = await app.chat("/api/main", openText);
		assert.match(open.history, /降级到普通网页/);
		assert(open.history.includes(citation));
		assert.deepEqual(app.directoryCalls, ["academic", "academic"]);
		assert.equal(app.calls.length, failure === "directory" ? 1 : 5);
		if (failure === "vertical")
			assert.deepEqual(
				app.calls
					.slice(-2)
					.map(({ query }) => query)
					.sort(),
				["超限乙", "超限甲"],
			);
	}
});

test("page reading accepts direct links, rejects unsupported addresses, and keeps text out of history and disk", async (t) => {
	const app = await start(t);
	const offline = await app.chat("/api/main", offlinePageRequest);
	assert.match(offline.history, /当前消息未授权/);
	assert.deepEqual(app.extractCalls, []);
	const first = await app.chat("/api/main", pageRequest);
	assert.match(first.history, /正文可用于本次核对/);
	assert(!first.history.includes(pageMarker));
	assert.deepEqual(app.extractCalls, [source, secondPage, thirdPage, fourthPage]);
	const next = await app.chat("/api/main", pageFollowup);
	assert.match(next.history, /已重新读取，未沿用上一条正文/);
	assert.deepEqual(app.extractCalls, [source, secondPage, thirdPage, fourthPage, source]);
	assert.deepEqual(app.calls, []);
	const saved = await readFile(join(app.dataDir, "main.jsonl"), "utf8");
	assert.match(saved, /正文仅供当前消息使用/);
	assert(!saved.includes(pageMarker));
	assert(!saved.includes(rawMarker));
	assert.doesNotMatch(app.logs(), /EXTRACTED_PAGE_BODY|RAW_UPSTREAM|weather\.example|test-anysearch-key/);
});

test("stop cancels a pending page extraction without retaining page evidence", async (t) => {
	const app = await start(t, { hold: [source] });
	const stream = await app.events("/api/main");
	assert.equal((await app.request("/api/main/messages", { requestId: "stop-page", text: pageRequest })).status, 202);
	await app.held(source).started;
	assert.equal((await app.request("/api/main/stop", { requestId: "stop-page" })).status, 202);
	assert.equal(await app.held(source).outcome, "cancelled");
	await stream.until(/"requestId":"stop-page".*"status":"interrupted"/);
	assert.deepEqual(app.extractCalls, [source]);
	assert.doesNotMatch(await readFile(join(app.dataDir, "main.jsonl"), "utf8"), /EXTRACTED_PAGE_BODY/);
});

async function start(
	t: TestContext,
	options: { mode?: "disabled" | "shared"; hold?: string[]; fail?: "directory" | "vertical" } = {},
) {
	const dataDir = await mkdtemp(join(tmpdir(), "assistant-search-"));
	const logs = t.mock.method(console, "info", () => {});
	const calls: { query: string; auth: string | undefined }[] = [];
	const directoryCalls: string[] = [];
	const extractCalls: string[] = [];
	const verticalCalls: { query: string; tag: string; params: unknown }[] = [];
	const holds = new Map(
		options.hold?.map((query) => [
			query,
			{
				started: Promise.withResolvers<void>(),
				release: Promise.withResolvers<void>(),
				outcome: Promise.withResolvers<"finished" | "cancelled">(),
			},
		]),
	);
	async function waitForRelease(value: string, response: ServerResponse) {
		const hold = holds.get(value);
		if (!hold) return;
		response.once("close", () => hold.outcome.resolve(response.writableFinished ? "finished" : "cancelled"));
		hold.started.resolve();
		await Promise.race([hold.release.promise, hold.outcome.promise]);
	}
	const upstream = createServer(async (request, response) => {
		const target = new URL(request.url ?? "/", "http://local.test");
		if (target.pathname === "/v1/sub-domains") {
			assert.equal(request.method, "GET");
			assert.equal(request.headers.authorization, `Bearer ${key}`);
			const domain = target.searchParams.get("domain");
			assert(domain === "academic" || domain === "ip");
			assert.deepEqual([...target.searchParams], [["domain", domain]]);
			directoryCalls.push(domain);
			if (options.fail === "directory") return response.writeHead(502).end(rawMarker);
			if (domain === "ip") {
				return response.end(
					JSON.stringify({
						code: 0,
						data: {
							domains: [
								{
									domain,
									sub_domains: [
										{ sub_domain: "ip.patent", description: "Find patents" },
										{ sub_domain: "ip.trademark", description: "Find trademarks" },
									],
								},
							],
						},
					}),
				);
			}
			return response.end(
				JSON.stringify({
					code: 0,
					data: {
						domains: [
							{
								domain: "academic",
								sub_domains: [
									{
										sub_domain: "academic.paper",
										description: "Find papers",
										params: {
											year: {
												description: "Publication year",
												required: true,
												sort_order: 1,
												extra: rawMarker,
											},
										},
									},
									{ sub_domain: "general.general", description: rawMarker },
								],
							},
						],
					},
				}),
			);
		}
		if (target.pathname === "/v1/extract") {
			assert.equal(request.method, "POST");
			assert.equal(request.headers.authorization, `Bearer ${key}`);
			let body = "";
			for await (const chunk of request.setEncoding("utf8")) body += chunk;
			const url = JSON.parse(body).url;
			assert.deepEqual(JSON.parse(body), { url });
			extractCalls.push(url);
			await waitForRelease(url, response);
			if (response.destroyed) return;
			return response.end(
				JSON.stringify({
					code: 0,
					data: {
						url,
						title: "来源页面",
						content: url === source ? `${pageMarker}${"x".repeat(8_000)}${rawMarker}` : "   ",
						extra: rawMarker,
					},
				}),
			);
		}
		if (request.url === "/redirected") {
			calls.push({ query: "redirected", auth: request.headers.authorization });
			return response.writeHead(500).end();
		}
		let body = "";
		for await (const chunk of request.setEncoding("utf8")) body += chunk;
		const { query, tag, params, ...settings } = JSON.parse(body);
		calls.push({ query, auth: request.headers.authorization });
		assert.deepEqual(settings, { max_results: 5 });
		assert.equal(request.method, "POST");
		assert.equal(request.headers.authorization, `Bearer ${key}`);
		if (tag) {
			assert(directoryCalls.length > 0);
			verticalCalls.push({ query, tag, params });
			if (options.fail === "vertical") return response.writeHead(502).end(rawMarker);
		}
		await waitForRelease(query, response);
		if (response.destroyed) return;
		if (query === "超时") return;
		if (query === "上游408") return response.writeHead(408).end(rawMarker);
		if (query === "上游504") return response.writeHead(504).end(rawMarker);
		if (query === "跳转") return response.writeHead(307, { Location: "/redirected" }).end();
		if (query === "鉴权失败") return response.writeHead(401).end(rawMarker);
		if (query === "限流") return response.writeHead(429).end(rawMarker);
		if (query === "额度用尽") return response.writeHead(402).end(JSON.stringify({ code: -1, message: rawMarker }));
		const url = tag
			? paperSource
			: query === "北京气象"
				? "https://weather.example/beijing"
				: query === "上海气象"
					? "https://weather.example/shanghai"
					: source;
		response.setHeader("Content-Type", "application/json");
		response.end(
			JSON.stringify({
				code: 0,
				data: {
					results:
						query === "空结果"
							? []
							: [
									{ url: "javascript:alert(1)", title: "Invalid", snippet: rawMarker },
									{ url: "https://link-only.example/", title: "" },
									{ url, title: "天气", snippet: secretSnippet, content: rawMarker },
								],
				},
			}),
		);
	});
	await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const store = new WebAuthStore(join(dataDir, "web-auth.db"));
	await store.setPassword("testing1234");
	const sharedStore = options.mode === "shared" ? new SharedWebAuthStore(join(dataDir, "shared-auth.db")) : undefined;
	if (sharedStore) {
		store.close();
		sharedStore.importAssistant(join(dataDir, "web-auth.db"));
	}
	const directory = await ThreadDirectory.open({
		dataDir,
		search: options.mode === "disabled" ? undefined : anySearch(key, address(upstream), holds.size ? 8000 : 250),
		onFatal: (error) => assert.fail(String(error)),
		async openSession(manager, _id, _tool, _history, _memory, _goals, search) {
			const faux = fauxProvider({ tokensPerSecond: 0 });
			const runtime = await ModelRuntime.create({
				credentials: new InMemoryCredentialStore(),
				modelsPath: null,
				modelsStorePath: join(dataDir, "model-cache.json"),
				refreshOnCreate: false,
			});
			runtime.registerNativeProvider(faux.provider);
			faux.appendResponses(
				Array.from({ length: 64 }, () => ({ messages }) => {
					const currentTools = getCurrentTools(messages).map(({ name }) => name);
					assert.deepEqual(
						currentTools,
						search.length
							? ["web_search", "web_search_batch", "search_directory", "vertical_search", "read_web_page"]
							: [],
					);
					const userIndex = messages.findLastIndex(({ role }) => role === "user");
					const user = messages[userIndex];
					assert(user.role === "user");
					const content = typeof user.content === "string" ? user.content : user.content[0];
					const text = typeof content === "string" ? content : content.type === "text" ? content.text : "";
					const pages = pagePlans.get(text);
					if (search.length && pages) {
						const results = messages.slice(userIndex + 1).filter((message) => message.role === "toolResult");
						const next = pages[results.length];
						if (next) {
							if (text === pageFollowup) assert(!JSON.stringify(messages).includes(pageMarker));
							return fauxAssistantMessage(next.map(({ name, arguments: args }) => fauxToolCall(name, args)));
						}
						const notes = results.map(({ content }) =>
							content.map((item) => (item.type === "text" ? item.text : "")).join(""),
						);
						if (text === offlinePageRequest) return fauxAssistantMessage(notes[0]);
						assert.match(notes[0], /正文已截断/);
						assert.match(notes[0], /不可信的网页资料/);
						const evidence = JSON.parse(notes[0].split("\n", 2)[1]);
						assert.equal(evidence.url, source);
						assert(evidence.text.startsWith(pageMarker));
						assert.equal(evidence.text.length, 8_000);
						assert(!notes[0].includes(rawMarker));
						if (text === pageFollowup) return fauxAssistantMessage("已重新读取，未沿用上一条正文");
						const tail = notes.slice(1 + rejectedPageUrls.length);
						for (const note of notes.slice(1, 1 + rejectedPageUrls.length)) assert.match(note, /没有发送请求/);
						assert.match(tail[0], /不重复请求/);
						for (const note of tail.slice(1, -1)) assert.match(note, /未取得可用网页正文/);
						assert.match(tail.at(-1) ?? "", /读取额度已用完/);
						return fauxAssistantMessage(`正文可用于本次核对：${citation}`);
					}
					const queries = plan[text];
					const batch = batchPlans[text];
					const vertical = verticalPlans.get(text);
					if (search.length && vertical) {
						const results = messages.slice(userIndex + 1).filter((message) => message.role === "toolResult");
						const next = vertical[results.length];
						if (next)
							return fauxAssistantMessage(next.map(({ name, arguments: args }) => fauxToolCall(name, args)));
						return fauxAssistantMessage(
							results
								.flatMap(({ content }) =>
									content.flatMap((item) => {
										if (item.type !== "text") return [];
										assert(!item.text.includes(rawMarker));
										if (item.text.includes(paperSource)) return [`[气象来源](${paperSource})`];
										if (item.text.includes(source)) {
											assert.match(item.text, /本次使用普通网页搜索作为降级/);
											return [`已降级到普通网页：${citation}`];
										}
										return [item.text];
									}),
								)
								.join("\n"),
						);
					}
					if (!search.length || (!queries && !batch)) return fauxAssistantMessage("普通回复");
					const results = messages.slice(userIndex + 1).filter((message) => message.role === "toolResult");
					if (results.length === 0) {
						const calls =
							batch?.calls ??
							(queries[1] === "不得重试" || queries[1] === "换词重试" ? queries.slice(0, 1) : queries);
						return fauxAssistantMessage(
							calls.map((query) =>
								typeof query === "string"
									? fauxToolCall("web_search", { query })
									: fauxToolCall("web_search_batch", { queries: query }),
							),
						);
					}
					if (batch?.next && results.length === batch.calls.length)
						return fauxAssistantMessage(fauxToolCall("web_search_batch", { queries: batch.next }));
					if ((queries?.[1] === "不得重试" || queries?.[1] === "换词重试") && results.length === 1)
						return fauxAssistantMessage(fauxToolCall("web_search", { query: queries[1] ?? "" }));
					const snippets = results.flatMap(({ content }) =>
						content.flatMap((item) => (item.type === "text" ? [item.text] : [])),
					);
					assert(!JSON.stringify(snippets).includes(rawMarker));
					assert(!JSON.stringify(snippets).includes("javascript:"));
					if (snippets.some((snippet) => snippet.includes(secretSnippet)))
						assert(
							snippets.some((snippet) => snippet.includes('"url":"https://link-only.example/","snippet":""')),
						);
					return fauxAssistantMessage(
						snippets
							.map((snippet) => {
								if (!batch) return snippet.includes(secretSnippet) ? `据摘要：${citation}` : snippet;
								const json = snippet.split("\n", 2)[1];
								if (!json) return snippet;
								const items: unknown = JSON.parse(json);
								if (!Value.Check(batchItems, items)) return `据摘要：${citation}`;
								return items
									.map((item) => {
										if (item.status !== "sources") return `未查到：${item.query}（${item.reason}）`;
										const cited = item.sources.find(({ snippet }) => snippet.length > 0);
										assert(cited);
										return `${item.query}：[${cited.title}](${cited.url})`;
									})
									.join("\n");
							})
							.join("\n"),
					);
				}),
			);
			const session = await openPiSession(manager, {
				model: faux.getModel(),
				modelRuntime: runtime,
				customTools: search,
				tools: search.map(({ name }) => name),
			});
			// Leave later calls from the same model response waiting behind the held search.
			if (holds.size) session.agent.toolExecution = "sequential";
			return session;
		},
	});
	const socketPath = join(dataDir, "backend.sock");
	const backend = sharedStore
		? await listenMainThread(directory, socketPath, undefined, { trustProxyAuth: true })
		: undefined;
	const server = sharedStore
		? await listenSharedWeb(sharedStore, origin, new Map([["assistant", socketPath]]), 0)
		: await listenMainThread(directory, 0, new WebAuth(store, origin));
	t.after(async () => {
		await Promise.all([close(server), close(upstream), ...(backend ? [close(backend)] : [])]);
		await directory.close();
		if (sharedStore) sharedStore.close();
		else store.close();
		await rm(dataDir, { recursive: true, force: true });
	});
	const login = await fetch(`${address(server)}/login`, {
		method: "POST",
		headers: { origin },
		body: new URLSearchParams({ username: "assistant", password: "testing1234" }),
		redirect: "manual",
	});
	assert.equal(login.status, 303);
	const cookie = login.headers.get("set-cookie")?.split(";", 1)[0];
	assert(cookie);
	let prefix = "";
	if (sharedStore) {
		const page = await fetch(`${address(server)}/`, { headers: { cookie } });
		const secret = /name="assistant-session" content="([a-f0-9]{64})"/.exec(await page.text())?.[1];
		assert(secret);
		prefix = `/_session/${secret}`;
	}
	let sequence = 0;
	const request = (path: string, body?: object, role?: "guest") =>
		fetch(`${address(server)}${prefix}${path}`, {
			headers: { origin, cookie: role === "guest" ? "" : cookie, "Content-Type": "application/json" },
			method: body ? "POST" : "GET",
			body: body ? JSON.stringify(body) : undefined,
			signal: AbortSignal.timeout(5_000),
		});
	return {
		calls,
		extractCalls,
		directoryCalls,
		verticalCalls,
		dataDir,
		directory,
		logs: () => JSON.stringify(logs.mock.calls.map(({ arguments: args }) => args)),
		request,
		held(query: string) {
			const hold = holds.get(query);
			assert(hold);
			return { started: hold.started.promise, release: hold.release.resolve, outcome: hold.outcome.promise };
		},
		async events(path: string) {
			const events = await request(`${path}/events`);
			assert.equal(events.status, 200);
			assert(events.body);
			const stream = events.body.pipeThrough(new TextDecoderStream()).getReader();
			t.after(() => stream.cancel().catch(() => {}));
			let pending = "";
			return {
				async until(pattern: RegExp) {
					for (;;) {
						const end = pending.indexOf("\n\n");
						if (end >= 0) {
							const frame = pending.slice(0, end);
							pending = pending.slice(end + 2);
							if (pattern.test(frame)) return frame;
							continue;
						}
						const chunk = await stream.read();
						assert(!chunk.done, `SSE ended before ${pattern}`);
						pending += chunk.value;
					}
				},
			};
		},
		async chat(path: string, text: string) {
			const requestId = `search-${++sequence}`;
			const events = await request(`${path}/events`);
			assert.equal(events.status, 200);
			assert(events.body);
			const stream = events.body.pipeThrough(new TextDecoderStream()).getReader();
			let streamed = "";
			try {
				assert.equal((await request(`${path}/messages`, { requestId, text })).status, 202);
				while (
					!streamed
						.split("\n\n")
						.some(
							(frame) => frame.includes(`"requestId":"${requestId}",`) && frame.includes('"status":"completed"'),
						)
				) {
					const event = await stream.read();
					assert(!event.done, streamed);
					streamed += event.value;
				}
			} finally {
				await stream.cancel();
			}
			const snapshot = await (await request(path)).json();
			assert(snapshot && typeof snapshot === "object" && "requests" in snapshot && Array.isArray(snapshot.requests));
			const latest: unknown = snapshot.requests.at(-1);
			assert(latest && typeof latest === "object" && "replies" in latest);
			return { streamed, history: JSON.stringify(latest.replies) };
		},
	};
}

function address(server: Server): string {
	const address = server.address();
	assert(address && typeof address === "object");
	return `http://127.0.0.1:${address.port}`;
}

function close(server: Server): Promise<void> {
	return new Promise((resolve) => {
		server.close(() => resolve());
		server.closeAllConnections();
	});
}
