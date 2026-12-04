// Exercises GitHub repository browsing, per-turn commit pinning, and tool guards (ADR 0042).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	InMemoryCredentialStore,
	type Message,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { GitHubClient } from "../src/main-thread/github-client.ts";
import type { ModelPolicyManager } from "../src/main-thread/model-policy.ts";
import { openPiSession } from "../src/main-thread/pi-session.ts";
import { ProactiveRunner } from "../src/main-thread/proactive-runner.ts";
import { ThreadDirectory } from "../src/main-thread/thread-directory.ts";
import { adminPass, json, lxyPass, startSharedApp } from "./shared-app.ts";

type Client = { request: (path: string, init?: RequestInit) => Promise<Response> };
type Script = (messages: Message[], tools: string[]) => AssistantMessage;
type ModelCall = {
	account: string;
	threadId: string;
	tools: string[];
	lastUser: string;
	system: string;
	messages: Message[];
};

const primaryToken = "github_pat_tool_primary_1234567890";
const otherToken = "github_pat_tool_other_0987654321";
const tokenA = "a".repeat(40);
const tokenB = "b".repeat(40);
const historical = "c".repeat(40);

test("GitHub tools appear only with a saved token and stay decoupled from web search", async (t) => {
	const app = await startHarness(t);
	const phone = await app.loginDevice("assistant", adminPass, "Xiaomi 13", "android");

	await app.chat(phone, "你好，先随便聊聊");
	const before = app.lastCall();
	assert(!before.tools.some((name) => name.startsWith("github_")), before.tools.join(","));
	assert.doesNotMatch(before.system, /GitHub 仓库中的代码/);

	assert.equal((await phone.request("/api/client/v1/github", json({ token: primaryToken }, "PUT"))).status, 200);
	await app.chat(phone, "不联网，帮我看看仓库");
	const configured = app.lastCall();
	for (const name of [
		"github_list_repos",
		"github_get_repo_status",
		"github_list_files",
		"github_read_file",
		"github_search_code",
		"github_get_recent_commits",
		"github_get_commit_diff",
	]) {
		assert(configured.tools.includes(name), `missing ${name} in ${configured.tools.join(",")}`);
	}
	assert.match(configured.system, /GitHub 仓库中的代码/);

	assert.equal((await phone.request("/api/client/v1/github", { method: "DELETE" })).status, 200);
	await app.chat(phone, "再普通聊一句");
	const after = app.lastCall();
	assert(!after.tools.some((name) => name.startsWith("github_")), after.tools.join(","));
	assert.doesNotMatch(after.system, /GitHub 仓库中的代码/);
});

test("GitHub browsing pins one commit per turn, honors historical SHAs, and reads public repositories", async (t) => {
	const app = await startHarness(t);
	const phone = await app.loginDevice("assistant", adminPass, "Xiaomi 13", "android");
	assert.equal((await phone.request("/api/client/v1/github", json({ token: primaryToken }, "PUT"))).status, 200);
	app.fake.resetCounters();

	await app.chat(phone, "看看 hello 仓库的实现", browseScript);
	assert.equal(app.fake.commitRequests.length, 1);
	assert(app.fake.contentRequests.length >= 2);
	assert(
		app.fake.contentRequests.every(({ ref }) => ref === tokenA),
		JSON.stringify(app.fake.contentRequests),
	);
	const browseResults = app.lastToolResults();
	assert(browseResults.some(({ text }) => text.includes(`commit: ${tokenA.slice(0, 7)}`)));
	assert(browseResults.some(({ text }) => text.includes("src/a.ts:1-3")));

	// A new turn re-resolves HEAD, so the next reads move to the new remote commit.
	app.fake.advanceHead();
	await app.chat(phone, "hello 现在到哪了", (messages) => {
		if (toolResults(messages).length === 0)
			return fauxAssistantMessage(fauxToolCall("github_get_repo_status", { repo: "octo/hello" }));
		return fauxAssistantMessage("已查看");
	});
	assert.equal(app.fake.commitRequests.length, 2);
	assert(app.lastToolResults().some(({ text }) => text.includes(tokenB.slice(0, 7))));

	// An explicit historical SHA bypasses the branch pin and sends no new HEAD resolution.
	await app.chat(phone, "看看历史版本", (messages) => {
		if (toolResults(messages).length === 0)
			return fauxAssistantMessage(
				fauxToolCall("github_read_file", { repo: "octo/hello", path: "src/a.ts", ref: historical }),
			);
		return fauxAssistantMessage("已查看历史版本");
	});
	assert.equal(app.fake.commitRequests.length, 2);
	assert.equal(app.fake.contentRequests.at(-1)?.ref, historical);

	// Public repositories are readable without adding them to a token allowlist.
	await app.chat(phone, "看看公开仓库", (messages) => {
		if (toolResults(messages).length === 0)
			return fauxAssistantMessage(fauxToolCall("github_list_files", { repo: "public/repo" }));
		return fauxAssistantMessage("已查看公开仓库");
	});
	assert.equal(app.fake.contentRequests.at(-1)?.path, "");
	assert.equal(app.fake.contentRequests.at(-1)?.ref, tokenB);

	// Side threads mount the same read-only tools.
	const created = await phone.request("/api/client/v1/threads", json({ title: "代码旁聊" }));
	assert.equal(created.status, 201);
	const { id } = (await created.json()) as { id: string };
	await app.chat(
		phone,
		"旁聊里看看仓库",
		(messages) => {
			if (toolResults(messages).length === 0) return fauxAssistantMessage(fauxToolCall("github_list_repos", {}));
			return fauxAssistantMessage("已查看");
		},
		`/api/client/v1/threads/${id}`,
	);
	const sideCall = app.calls.find((call) => call.threadId === id);
	assert(sideCall, "expected a model call from the side thread");
	assert(sideCall.tools.includes("github_get_repo_status"));
	assert.equal(app.fake.userRepoRequests, 1); // the save was reset out of the counter
});

test("GitHub tools reject traversal, binaries, oversized output, and exhausted budgets", async (t) => {
	const app = await startHarness(t);
	const phone = await app.loginDevice("assistant", adminPass, "Xiaomi 13", "android");
	assert.equal((await phone.request("/api/client/v1/github", json({ token: primaryToken }, "PUT"))).status, 200);

	await app.chat(phone, "检查文件边界", (messages) => {
		const results = toolResults(messages);
		if (results.length === 0)
			return fauxAssistantMessage(fauxToolCall("github_read_file", { repo: "octo/hello", path: "../secret" }));
		if (results.length === 1)
			return fauxAssistantMessage(fauxToolCall("github_read_file", { repo: "octo/hello", path: "bin.dat" }));
		if (results.length === 2)
			return fauxAssistantMessage(
				fauxToolCall("github_read_file", { repo: "octo/hello", path: "big.ts", startLine: 1, endLine: 1000 }),
			);
		if (results.length === 3)
			return fauxAssistantMessage(
				fauxToolCall("github_read_file", { repo: "octo/hello", path: "src/a.ts", startLine: 9999 }),
			);
		return fauxAssistantMessage("边界检查完成");
	});
	const bounded = app.lastToolResults();
	assert.match(bounded[0].text, /路径不合法/);
	assert.match(bounded[1].text, /二进制/);
	assert.match(bounded[2].text, /32 KB/);
	assert(Buffer.byteLength(bounded[2].text) <= 32 * 1024, String(Buffer.byteLength(bounded[2].text)));
	assert.match(bounded[3].text, /超出文件总行数/);
	assert(!app.fake.contentRequests.some(({ path }) => path.includes("..")));

	// The thirteenth call in one turn is rejected before any upstream request, across all seven tools.
	app.fake.resetCounters();
	const calls = [
		() => fauxToolCall("github_list_repos", {}),
		() => fauxToolCall("github_get_repo_status", { repo: "octo/hello" }),
		() => fauxToolCall("github_list_files", { repo: "octo/hello" }),
		() => fauxToolCall("github_read_file", { repo: "octo/hello", path: "src/a.ts" }),
		() => fauxToolCall("github_search_code", { repo: "octo/hello", query: "needle" }),
		() => fauxToolCall("github_get_recent_commits", { repo: "octo/hello", limit: 2 }),
		() => fauxToolCall("github_get_commit_diff", { repo: "octo/hello", commit: tokenA }),
	];
	await app.chat(phone, "混合调用七个工具", (messages) => {
		const results = toolResults(messages);
		if (results.length < 13) return fauxAssistantMessage(calls[results.length % calls.length]());
		return fauxAssistantMessage("预算结束");
	});
	assert.equal(app.fake.userRepoRequests, 2);
	assert.match(app.lastToolResults().at(-1)?.text ?? "", /12 次上限/);
});

test("GitHub code search stays inside the target repository and recent commits follow the turn pin", async (t) => {
	const app = await startHarness(t);
	const phone = await app.loginDevice("assistant", adminPass, "Xiaomi 13", "android");
	assert.equal((await phone.request("/api/client/v1/github", json({ token: primaryToken }, "PUT"))).status, 200);
	app.fake.resetCounters();

	await app.chat(phone, "搜索并看历史", (messages) => {
		const results = toolResults(messages);
		if (results.length === 0)
			return fauxAssistantMessage(fauxToolCall("github_search_code", { repo: "octo/hello", query: "needle" }));
		if (results.length === 1)
			return fauxAssistantMessage(fauxToolCall("github_get_recent_commits", { repo: "octo/hello", limit: 5 }));
		return fauxAssistantMessage("搜索和历史完成");
	});
	assert.equal(app.fake.searchQueries.length, 1);
	assert.equal(app.fake.searchQueries[0], "needle repo:octo/hello");
	assert.equal(app.fake.searchAccepts[0], "application/vnd.github.text-match+json");
	const searched = app.lastToolResults();
	assert.match(searched[0].text, /默认分支代码索引/);
	assert.match(searched[0].text, /src\/a\.ts/);
	assert.match(searched[0].text, /needle = 1/);
	assert.match(searched[1].text, new RegExp(`commit: ${tokenA.slice(0, 7)}`));
	assert.equal(app.fake.commitRequests.at(-1)?.ref, tokenA);
	assert.match(searched[1].text, /historical change/);

	// Scope qualifiers in the model's query cannot widen the search beyond the target repository.
	const searchesBefore = app.fake.searchQueries.length;
	await app.chat(phone, "试图越界搜索", (messages) => {
		if (toolResults(messages).length === 0)
			return fauxAssistantMessage(
				fauxToolCall("github_search_code", { repo: "octo/hello", query: "needle repo:other/repo" }),
			);
		return fauxAssistantMessage("已说明");
	});
	assert.equal(app.fake.searchQueries.length, searchesBefore);
	assert.match(app.lastToolResults()[0].text, /不能包含 repo:/);
});

test("GitHub commit diff keeps total and per-file output bounded", async (t) => {
	const app = await startHarness(t);
	const phone = await app.loginDevice("assistant", adminPass, "Xiaomi 13", "android");
	assert.equal((await phone.request("/api/client/v1/github", json({ token: primaryToken }, "PUT"))).status, 200);
	app.fake.resetCounters();

	await app.chat(phone, "看看两次提交的 diff", (messages) => {
		const results = toolResults(messages);
		if (results.length === 0)
			return fauxAssistantMessage(fauxToolCall("github_get_commit_diff", { repo: "octo/hello", commit: tokenA }));
		if (results.length === 1)
			return fauxAssistantMessage(
				fauxToolCall("github_get_commit_diff", { repo: "octo/hello", commit: "e".repeat(40) }),
			);
		return fauxAssistantMessage("diff 完成");
	});
	const [small, huge] = app.lastToolResults();
	assert.match(small.text, /src\/a\.ts/);
	assert.match(small.text, /\+export const b = 2/);
	assert.match(small.text, /README\.md/);
	assert.match(huge.text, /32 KB/);
	assert.match(huge.text, /此文件 patch 已截断/);
	assert.match(huge.text, /github_read_file/);
	assert(Buffer.byteLength(huge.text) <= 32 * 1024, String(Buffer.byteLength(huge.text)));
	assert.equal(app.fake.diffRequests.length, 2);
});

test("GitHub upstream failures return sanitized guidance without leaking the token", async (t) => {
	const app = await startHarness(t);
	const phone = await app.loginDevice("assistant", adminPass, "Xiaomi 13", "android");
	assert.equal((await phone.request("/api/client/v1/github", json({ token: primaryToken }, "PUT"))).status, 200);

	const cases: [Parameters<typeof app.fake.setMode>[0], RegExp][] = [
		["unauthorized", /Android 设置页/],
		["forbidden", /权限/],
		["rate_limited", /速率限制/],
		["server", /暂时不可用/],
	];
	for (const [mode, expected] of cases) {
		app.fake.setMode(mode);
		await app.chat(phone, `失败场景 ${mode}`, (messages) => {
			if (toolResults(messages).length === 0)
				return fauxAssistantMessage(fauxToolCall("github_get_repo_status", { repo: "octo/hello" }));
			return fauxAssistantMessage("已说明失败原因");
		});
		const text = app.lastToolResults()[0].text;
		assert.match(text, expected, mode);
		assert.doesNotMatch(text, new RegExp(primaryToken), mode);
	}
});

test("GitHub requests time out after the hard deadline with a safe error", { timeout: 25_000 }, async (t) => {
	const fake = await startFakeGitHub(t);
	fake.setMode("timeout");
	const client = new GitHubClient({ apiBaseUrl: fake.url });
	const started = Date.now();
	const result = await client.getRepository(primaryToken, "octo/hello");
	assert.equal(result.ok, false);
	if (!result.ok) {
		assert.equal(result.error.code, "timeout");
		assert.match(result.error.message, /超时/);
		assert.doesNotMatch(result.error.message, new RegExp(primaryToken));
	}
	assert(Date.now() - started >= 14_000, String(Date.now() - started));
});

test("other accounts keep their own GitHub tool state", async (t) => {
	const app = await startHarness(t);
	const primary = await app.loginDevice("assistant", adminPass, "Xiaomi 13", "android");
	const other = await app.loginDevice("lxy", lxyPass, "Pixel 9", "android");
	assert.equal((await primary.request("/api/client/v1/github", json({ token: primaryToken }, "PUT"))).status, 200);

	await app.chat(other, "我这边看看仓库");
	assert(!app.lastCall().tools.some((name) => name.startsWith("github_")));

	await app.fake.addToken(otherToken);
	assert.equal((await other.request("/api/client/v1/github", json({ token: otherToken }, "PUT"))).status, 200);
	await app.chat(other, "现在看看仓库");
	assert(app.lastCall().tools.includes("github_list_repos"));
	await app.chat(primary, "我这边也看看");
	assert(app.lastCall().tools.includes("github_list_repos"));
});

test("scheduled background agent runs never mount GitHub tools", async (t) => {
	const dataDir = await mkdtemp(join(tmpdir(), "github-background-"));
	t.after(() => rm(dataDir, { recursive: true, force: true }));
	const faux = fauxProvider({ tokensPerSecond: 0 });
	const runtime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		modelsStorePath: join(dataDir, "models.json"),
		refreshOnCreate: false,
	});
	runtime.registerNativeProvider(faux.provider);
	const observed: string[][] = [];
	faux.appendResponses([
		(context: TranscriptContext) => {
			observed.push(getCurrentTools(context.messages).map(({ name }) => name));
			return fauxAssistantMessage("后台检查完成");
		},
	]);
	const directory = await ThreadDirectory.open({
		dataDir,
		enableModelPolicy: false,
		proactive: { disableAutoStart: true },
		onFatal: (error) => {
			throw error;
		},
		openSession: async (manager) => openPiSession(manager, { model: faux.getModel(), modelRuntime: runtime }),
	});
	const store = directory.proactive;
	assert(store);
	const model = faux.getModel();
	// Only the members the background runner reads are needed; no production seam is added.
	const fakeModels = {
		runtime,
		resolveSelection: () => ({
			piModel: model,
			model: { providerId: model.provider, modelKey: `${model.provider}/${model.id}`, displayName: "Faux" },
			selection: { effectiveThinkingLevel: "off", fallbackApplied: false },
		}),
		acquireProvider: () => () => {},
	} as unknown as ModelPolicyManager;
	const runner = new ProactiveRunner({
		dataDir,
		store,
		mainThread: () => directory.thread("main"),
		memory: () => directory.memory,
		goals: () => directory.goals,
		persona: () => directory.persona,
		models: () => fakeModels,
	});
	t.after(async () => {
		await runner.close();
		await directory.close();
	});
	const created = store.createJob({
		title: "后台公开动态检查",
		mode: "agent_run",
		prompt: "检查公开动态并汇报",
		schedule: { kind: "daily", time: "09:00" },
	});
	assert.equal(created.kind, "created");
	assert.equal(runner.runNow(created.job.id).kind, "started");
	await runner.drain();
	assert.equal(observed.length, 1);
	assert(!observed[0].some((name) => name.startsWith("github_")), observed[0].join(","));
});

async function startHarness(t: TestContext) {
	const fake = await startFakeGitHub(t);
	const calls: ModelCall[] = [];
	let script: Script = () => fauxAssistantMessage("好的");
	const app = await startSharedApp(t, {
		enableModelPolicy: false,
		githubApiBaseUrl: fake.url,
		openSession(username, dataDir) {
			return async (
				manager,
				threadId,
				_tool,
				_history,
				_memory,
				_goals,
				_search,
				_output,
				_jobs,
				_persona,
				_personaDraft,
				github,
			) => {
				const faux = fauxProvider({ tokensPerSecond: 0 });
				const runtime = await ModelRuntime.create({
					credentials: new InMemoryCredentialStore(),
					modelsPath: null,
					modelsStorePath: join(dataDir, "models.json"),
					refreshOnCreate: false,
				});
				runtime.registerNativeProvider(faux.provider);
				faux.appendResponses(
					Array.from({ length: 400 }, () => (context: TranscriptContext) => {
						const tools = getCurrentTools(context.messages).map(({ name }) => name);
						const lastUser = latestUserText(context.messages);
						const system = getCurrentSystemPrompt(context.messages);
						calls.push({ account: username, threadId, tools, lastUser, system, messages: context.messages });
						return script(context.messages, tools);
					}),
				);
				return openPiSession(manager, {
					model: faux.getModel(),
					modelRuntime: runtime,
					customTools: github.tools,
					tools: github.tools.map(({ name }) => name),
					extensions: [github.extension],
				});
			};
		},
	});
	let sequence = 0;
	return {
		...app,
		fake,
		calls,
		lastCall() {
			const call = calls.at(-1);
			assert(call, "expected at least one model call");
			return call;
		},
		lastToolResults() {
			const call = calls.at(-1);
			if (!call) return [];
			const userIndex = call.messages.findLastIndex(({ role }) => role === "user");
			return call.messages
				.slice(userIndex + 1)
				.filter((message) => message.role === "toolResult")
				.map((message) => ({ toolName: message.toolName, text: messageText(message.content) }));
		},
		async chat(target: Client, text: string, nextScript?: Script, path = "/api/client/v1/main") {
			if (nextScript) script = nextScript;
			const requestId = `github-${++sequence}`;
			const events = await target.request(`${path}/events`);
			assert.equal(events.status, 200);
			assert(events.body);
			const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
			let streamed = "";
			try {
				const sent = await target.request(`${path}/messages`, json({ requestId, text }));
				assert.equal(sent.status, 202);
				while (
					!streamed
						.split("\n\n")
						.some(
							(frame) => frame.includes(`"requestId":"${requestId}",`) && frame.includes('"status":"completed"'),
						)
				) {
					const event = await reader.read();
					assert(!event.done, streamed);
					streamed += event.value;
				}
			} finally {
				await reader.cancel();
			}
		},
	};
}

function browseScript(messages: Message[]): AssistantMessage {
	const results = toolResults(messages);
	if (results.length === 0)
		return fauxAssistantMessage(fauxToolCall("github_get_repo_status", { repo: "octo/hello" }));
	if (results.length === 1)
		return fauxAssistantMessage(fauxToolCall("github_list_files", { repo: "octo/hello", path: "src" }));
	if (results.length === 2)
		return fauxAssistantMessage(
			fauxToolCall("github_read_file", { repo: "octo/hello", path: "src/a.ts", startLine: 1, endLine: 3 }),
		);
	return fauxAssistantMessage("hello 仓库已看完");
}

type ToolResult = { toolName: string; text: string };

function toolResults(messages: Message[]): ToolResult[] {
	const userIndex = messages.findLastIndex(({ role }) => role === "user");
	return messages
		.slice(userIndex + 1)
		.filter((message) => message.role === "toolResult")
		.map((message) => ({ toolName: message.toolName, text: messageText(message.content) }));
}

function latestUserText(messages: Message[]): string {
	const message = messages.findLast(({ role }) => role === "user");
	return message ? messageText(message.content) : "";
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((part) =>
			part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part
				? [String(part.text)]
				: [],
		)
		.join("\n");
}

type FakeMode = "ok" | "unauthorized" | "forbidden" | "rate_limited" | "server" | "timeout";
type FakeFile = { text: string } | { bytes: Buffer };

async function startFakeGitHub(t: TestContext) {
	const tokens = new Set<string>([primaryToken]);
	let mode: FakeMode = "ok";
	let head = tokenA;
	let userRepoRequests = 0;
	const commitRequests: { ref: string }[] = [];
	const contentRequests: { repo: string; path: string; ref: string }[] = [];
	const searchQueries: string[] = [];
	const searchAccepts: string[] = [];
	const diffRequests: string[] = [];
	const server = createServer((request, response) => {
		const url = new URL(request.url ?? "", "http://localhost");
		const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
		if (mode === "unauthorized" || !token || !tokens.has(token)) {
			respond(response, 401, { message: "Bad credentials" });
			return;
		}
		if (mode === "forbidden") return respond(response, 403, { message: "Forbidden" });
		if (mode === "rate_limited")
			return respond(response, 429, { message: "rate limited" }, { "x-ratelimit-remaining": "0" });
		if (mode === "server") return respond(response, 503, { message: "unavailable" });
		if (mode === "timeout") return;

		if (request.method === "GET" && url.pathname === "/user/repos") {
			userRepoRequests++;
			respond(
				response,
				200,
				[
					{
						full_name: "octo/hello",
						default_branch: "main",
						private: false,
						updated_at: "2026-11-30T10:00:00Z",
					},
				],
				{ "github-authentication-token-expiration": "2026-12-31 23:59:59 UTC" },
			);
			return;
		}
		if (request.method === "GET" && url.pathname === "/search/code") {
			const query = url.searchParams.get("q") ?? "";
			searchQueries.push(query);
			searchAccepts.push(request.headers.accept ?? "");
			respond(response, 200, {
				total_count: 2,
				incomplete_results: false,
				items: [
					{
						name: "a.ts",
						path: "src/a.ts",
						sha: "f".repeat(40),
						text_matches: [{ fragment: "export const needle = 1;\nexport const other = 2;" }],
					},
					{
						name: "README.md",
						path: "README.md",
						sha: "e".repeat(40),
						text_matches: [{ fragment: "needle in docs" }],
					},
				],
			});
			return;
		}
		const match = /^\/repos\/([^/]+)\/([^/]+)(?:\/(commits|contents)(?:\/(.*))?)?$/.exec(url.pathname);
		if (!match) return respond(response, 404, { message: "Not Found" });
		const repo = `${decodeURIComponent(match[1])}/${decodeURIComponent(match[2])}`;
		const resource = match[3];
		if (!resource) {
			respond(response, 200, {
				full_name: repo,
				default_branch: repo === "public/repo" ? "trunk" : "main",
				private: repo === "octo/private",
			});
			return;
		}
		if (resource === "commits" && match[4]) {
			const requested = decodeURIComponent(match[4]);
			diffRequests.push(requested);
			const sha = /^[0-9a-f]{40}$/.test(requested) ? requested : tokenA;
			respond(response, 200, {
				sha,
				commit: {
					message: "diff for tests",
					author: { date: "2026-12-02T09:00:00Z" },
				},
				files: requested.startsWith("e".repeat(7)) ? hugeDiffFiles() : smallDiffFiles(),
			});
			return;
		}
		if (resource === "commits") {
			const ref = url.searchParams.get("sha") ?? "main";
			const requestedLimit = Math.max(1, Number(url.searchParams.get("per_page") ?? "1"));
			commitRequests.push({ ref });
			const history = [
				{ sha: head, message: `head ${head.slice(0, 7)}`, date: "2026-12-02T09:00:00Z" },
				{ sha: historical, message: "historical change", date: "2026-12-01T09:00:00Z" },
				{ sha: "d".repeat(40), message: "older change", date: "2026-11-30T09:00:00Z" },
			];
			respond(
				response,
				200,
				history.slice(0, requestedLimit).map((entry) => ({
					sha: entry.sha,
					commit: {
						message: entry.message,
						author: { name: "Octo Dev", date: entry.date },
					},
				})),
			);
			return;
		}
		const path = match[4] ? decodeURIComponent(match[4]) : "";
		const ref = url.searchParams.get("ref") ?? "";
		contentRequests.push({ repo, path, ref });
		if (!directory(repo, path, response)) {
			const file = fakeFile(repo, path);
			if (!file) return respond(response, 404, { message: "Not Found" });
			const bytes = "text" in file ? Buffer.from(file.text) : file.bytes;
			respond(response, 200, {
				type: "file",
				name: path.split("/").at(-1),
				path,
				sha: "f".repeat(40),
				size: bytes.byteLength,
				encoding: "base64",
				content: bytes.toString("base64"),
			});
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(
		() =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	);
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		commitRequests,
		contentRequests,
		searchQueries,
		searchAccepts,
		diffRequests,
		get userRepoRequests() {
			return userRepoRequests;
		},
		advanceHead() {
			head = tokenB;
		},
		setMode(value: FakeMode) {
			mode = value;
		},
		async addToken(token: string) {
			tokens.add(token);
		},
		resetCounters() {
			userRepoRequests = 0;
			commitRequests.length = 0;
			contentRequests.length = 0;
			searchQueries.length = 0;
			searchAccepts.length = 0;
			diffRequests.length = 0;
		},
	};
}

function directory(repo: string, path: string, response: ServerResponse): boolean {
	if (repo === "public/repo" && path === "") {
		respond(response, 200, [
			{ name: "README.md", path: "README.md", type: "file", size: 20 },
			{ name: "src", path: "src", type: "dir", size: 0 },
		]);
		return true;
	}
	if (repo === "octo/hello" && path === "") {
		respond(response, 200, [
			{ name: "README.md", path: "README.md", type: "file", size: 20 },
			{ name: "src", path: "src", type: "dir", size: 0 },
			{ name: "bin.dat", path: "bin.dat", type: "file", size: 5 },
			{ name: "big.ts", path: "big.ts", type: "file", size: 100_000 },
		]);
		return true;
	}
	if (path === "src") {
		respond(response, 200, [
			{ name: "a.ts", path: "src/a.ts", type: "file", size: 76 },
			{ name: "nested", path: "src/nested", type: "dir", size: 0 },
		]);
		return true;
	}
	return false;
}

function fakeFile(repo: string, path: string): FakeFile | undefined {
	if (repo === "octo/hello" && path === "src/a.ts") {
		return {
			text: ["export const a = 1;", "export const b = 2;", "export const c = 3;", "export const d = 4;"].join("\n"),
		};
	}
	if (repo === "octo/hello" && path === "big.ts") {
		return { text: Array.from({ length: 1000 }, () => "x".repeat(100)).join("\n") };
	}
	if (repo === "octo/hello" && path === "bin.dat") {
		return { bytes: Buffer.from([0, 1, 2, 3, 4]) };
	}
	if (repo === "public/repo" && path === "README.md") return { text: "# Public\n" };
	return;
}

function smallDiffFiles() {
	return [
		{
			filename: "src/a.ts",
			status: "modified",
			additions: 2,
			deletions: 1,
			changes: 3,
			patch: "@@ -1,2 +1,3 @@\n-export const a = 0;\n+export const a = 1;\n+export const b = 2;",
		},
		{
			filename: "README.md",
			status: "added",
			additions: 1,
			deletions: 0,
			changes: 1,
			patch: "@@ -0,0 +1 @@\n+docs",
		},
	];
}

function hugeDiffFiles() {
	return [
		{
			filename: "src/huge-0.ts",
			status: "modified",
			additions: 1,
			deletions: 1,
			changes: 2,
			patch: `@@ -1 +1 @@\n-${"a".repeat(200)}\n+${"b".repeat(20_000)}`,
		},
		...Array.from({ length: 7 }, (_, index) => ({
			filename: `src/huge-${index + 1}.ts`,
			status: "modified" as const,
			additions: 1,
			deletions: 1,
			changes: 2,
			patch: `@@ -1 +1 @@\n-${"old".repeat(100)}\n+${"new".repeat(700)}`,
		})),
	];
}

function respond(response: ServerResponse, status: number, body: object, headers: Record<string, string> = {}): void {
	response.writeHead(status, { "content-type": "application/json", ...headers });
	response.end(JSON.stringify(body));
}
