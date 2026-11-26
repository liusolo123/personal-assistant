// Verifies search stays available for attachment messages, attachment rereads, and cross-thread lookups (ADR 0027).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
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
import { anySearch } from "../src/main-thread/anysearch.ts";
import { listenMainThread } from "../src/main-thread/http.ts";
import { openPiSession } from "../src/main-thread/pi-session.ts";
import { ThreadDirectory } from "../src/main-thread/thread-directory.ts";
import { WebAuth } from "../src/main-thread/web-auth.ts";
import { WebAuthStore } from "../src/main-thread/web-auth-store.ts";

const key = "test-anysearch-key";
const publicNotice = "只能包含公开信息";

test("an attachment message can search and carries the public-keyword notice", async (t) => {
	const app = await start(t);
	await app.upload("/api/main", "with-file", "file-1", "notes.md", Buffer.from("周三跑步 5 公里"));
	const { history } = await app.chat("/api/main", "看看附件并联网核对公开事实", "with-file", ["file-1"]);
	assert.match(history, /据摘要/);
	assert.deepEqual(app.queries(), ["公开资料"]);
	assert(app.observed.some((entry) => entry.includes(publicNotice)));
});

test("a reread of an earlier attachment can search", async (t) => {
	const app = await start(t);
	await app.upload("/api/main", "first", "file-1", "notes.md", Buffer.from("周三跑步 5 公里"));
	await app.chat("/api/main", "先保存这份材料", "first", ["file-1"]);
	const { history } = await app.chat("/api/main", "总结一下附件并联网核对公开资料");
	assert.match(history, /据摘要/);
	assert.deepEqual(app.queries(), ["公开资料"]);
});

test("a cross-thread plain-text lookup can search", async (t) => {
	const app = await start(t);
	const side = await app.createSide("运动");
	await app.chat(`/api/threads/${side}`, "我们定的是周三跑步");
	const { history } = await app.chat("/api/main", "帮我看看「运动」里定的跑步安排并联网核对");
	assert.match(history, /来源会话：运动/);
	assert.match(history, /据摘要/);
	assert.deepEqual(app.queries(), ["公开资料"]);
});

test("a cross-thread attachment reread can search and carries the notice", async (t) => {
	const app = await start(t);
	const side = await app.createSide("运动");
	await app.upload(`/api/threads/${side}`, "side-file", "file-9", "data.md", Buffer.from("周三跑步 5 公里"));
	await app.chat(`/api/threads/${side}`, "这是我们的训练数据", "side-file", ["file-9"]);
	const { history } = await app.chat("/api/main", "帮我看看「运动」里的附件并联网核对");
	assert.match(history, /来源会话：运动|据摘要/);
	assert.deepEqual(app.queries(), ["公开资料"]);
	assert(app.observed.some((entry) => entry.includes(publicNotice)));
});

test("the no-network rule still applies to attachment messages", async (t) => {
	const app = await start(t);
	await app.upload("/api/main", "offline", "file-1", "notes.md", Buffer.from("周三跑步 5 公里"));
	const { history } = await app.chat("/api/main", "不要联网，看看附件并核对", "offline", ["file-1"]);
	assert.match(history, /未授权公开网页搜索/);
	assert.deepEqual(app.queries(), []);
});

async function start(t: TestContext) {
	const dataDir = await mkdtemp(join(tmpdir(), "assistant-scope-"));
	t.mock.method(console, "info", () => {});
	const queries: string[] = [];
	const observed: string[] = [];
	const upstream = createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request.setEncoding("utf8")) body += chunk;
		const { query } = JSON.parse(body);
		queries.push(query);
		response.setHeader("Content-Type", "application/json");
		response.end(
			JSON.stringify({
				code: 0,
				data: {
					results: [{ url: "https://weather.example/today", title: "天气", snippet: "公开摘要。" }],
				},
			}),
		);
	});
	await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const store = new WebAuthStore(join(dataDir, "web-auth.db"));
	await store.setPassword("testing1234");
	const directory = await ThreadDirectory.open({
		dataDir,
		search: anySearch(key, address(upstream), 2000),
		onFatal: (error) => assert.fail(String(error)),
		async openSession(manager, _id, tool, history, memory, goals, search, output) {
			const faux = fauxProvider({ tokensPerSecond: 0 });
			const runtime = await ModelRuntime.create({
				credentials: new InMemoryCredentialStore(),
				modelsPath: null,
				modelsStorePath: join(dataDir, "model-cache.json"),
				refreshOnCreate: false,
			});
			runtime.registerNativeProvider(faux.provider);
			const customTools = [tool, ...history.tools, memory.tool, ...goals.tools, ...search, output];
			faux.appendResponses(
				Array.from({ length: 64 }, () => ({ messages }) => {
					const names = getCurrentTools(messages).map(({ name }) => name);
					for (const name of [
						"web_search",
						"web_search_batch",
						"search_directory",
						"vertical_search",
						"read_web_page",
					])
						assert(names.includes(name), `missing ${name} in ${names.join(",")}`);
					const userIndex = messages.findLastIndex(({ role }) => role === "user");
					const user = messages[userIndex];
					assert(user.role === "user");
					const text =
						typeof user.content === "string"
							? user.content
							: user.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
					const results = messages.slice(userIndex + 1).filter((message) => message.role === "toolResult");
					observed.push(JSON.stringify(messages));
					if (results.length === 0) {
						if (text.includes("「运动」") && names.includes("list_threads"))
							return fauxAssistantMessage(fauxToolCall("list_threads", {}));
						if (/联网|核对/.test(text) || text.startsWith("{"))
							return fauxAssistantMessage(fauxToolCall("web_search", { query: "公开资料" }));
						return fauxAssistantMessage("好的");
					}
					if (results.length === 1 && results[0].toolName === "list_threads") {
						const listText = results[0].content.find((item) => item.type === "text")?.text ?? "[]";
						const threads = JSON.parse(listText) as { id: string; title: string }[];
						const target = threads.find(({ title }) => title === "运动");
						assert(target, `missing 运动 thread in ${listText}`);
						return fauxAssistantMessage([
							fauxToolCall("read_thread_history", { threadId: target.id, keywords: "跑步" }),
							fauxToolCall("web_search", { query: "公开资料" }),
						]);
					}
					const snippets = results.flatMap(({ content }) =>
						content.flatMap((item) => (item.type === "text" ? [item.text] : [])),
					);
					const prefix = snippets.some((snippet) => snippet.includes("来源会话「运动」"))
						? "来源会话：运动\n"
						: "";
					return fauxAssistantMessage(
						`${prefix}${snippets
							.map((snippet) => (snippet.includes("公开摘要") ? "据摘要：公开资料已核对" : snippet))
							.join("\n")}`,
					);
				}),
			);
			return openPiSession(manager, {
				model: faux.getModel(),
				modelRuntime: runtime,
				customTools,
				tools: customTools.map(({ name }) => name),
				extensions: [history.extension, memory.extension, goals.extension],
			});
		},
	});
	const probe = createServer();
	await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
	const probeAddress = probe.address();
	assert(probeAddress && typeof probeAddress === "object");
	const origin = `http://127.0.0.1:${probeAddress.port}`;
	await close(probe);
	const server = await listenMainThread(directory, probeAddress.port, new WebAuth(store, origin));
	t.after(async () => {
		await close(server);
		await close(upstream);
		await directory.close();
		store.close();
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
	let sequence = 0;
	const request = (path: string, body?: object) =>
		fetch(`${address(server)}${path}`, {
			headers: { origin, cookie, "Content-Type": "application/json" },
			method: body ? "POST" : "GET",
			body: body ? JSON.stringify(body) : undefined,
			signal: AbortSignal.timeout(5_000),
		});
	return {
		queries: () => queries,
		observed,
		async createSide(title: string) {
			const response = await request("/api/threads", { title });
			assert.equal(response.status, 201);
			const created = await response.json();
			assert(created && typeof created === "object" && "id" in created && typeof created.id === "string");
			return created.id;
		},
		async upload(path: string, requestId: string, id: string, name: string, bytes: Buffer) {
			const response = await fetch(`${address(server)}${path}/attachments/${id}`, {
				method: "PUT",
				headers: {
					origin,
					cookie,
					"Content-Type": "application/octet-stream",
					"X-Upload-Request": requestId,
					"X-Filename": encodeURIComponent(name),
				},
				body: Uint8Array.from(bytes),
			});
			assert.equal(response.status, 201);
		},
		async chat(path: string, text: string, requestId?: string, files?: string[]) {
			const id = requestId ?? `scope-${++sequence}`;
			const events = await request(`${path}/events`);
			assert.equal(events.status, 200);
			assert(events.body);
			const stream = events.body.pipeThrough(new TextDecoderStream()).getReader();
			let streamed = "";
			try {
				const attachmentDigest = files
					? createHash("sha256")
							.update(`${files.toSorted().join("\n")}\n`)
							.digest("hex")
					: undefined;
				assert.equal((await request(`${path}/messages`, { requestId: id, text, attachmentDigest })).status, 202);
				while (
					!streamed
						.split("\n\n")
						.some((frame) => frame.includes(`"requestId":"${id}",`) && frame.includes('"status":"completed"'))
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
			const latest = snapshot.requests.find(({ requestId }: { requestId: string }) => requestId === id);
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
