// Exercises public file download against a local server with injected DNS and transport.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { type FetchLookup, fetchUrlTool } from "../src/main-thread/fetch-url.ts";
import { type SearchAccess, searchAccess } from "../src/main-thread/search-tool.ts";

const publicAddress = [{ address: "93.184.216.34", family: 4 }];
const body = "day,distance\n2026-11-25,5\n";

test("downloads a public file into the workspace and spends the per-message budget", async (t) => {
	const app = await start(t);
	const access = app.access();
	const first = await app.run(access, "http://data.example/data.csv");
	assert(!first.isError);
	assert.match(first.text, /downloads\/data\.csv（text\/csv，26 字节）/);
	assert.equal(await readFile(join(app.workspaceDir, "downloads", "data.csv"), "utf8"), body);
	assert.equal(access?.budget.downloads, 1);
	const second = await app.run(access, "http://data.example/data.csv");
	assert.match(second.text, /data\.csv-2/);
	assert.equal(access?.budget.downloads, 0);
	const third = await app.run(access, "http://data.example/data.csv");
	assert(third.isError);
	assert.match(third.text, /下载额度已用完/);
	assert.equal(app.paths.length, 2);
});

test("rejects non-public targets before any outbound request", async (t) => {
	const app = await start(t);
	const access = app.access();
	for (const url of [
		"http://127.0.0.1/data.csv",
		"http://localhost/data.csv",
		"http://server.internal/data.csv",
		"http://user:password@data.example/data.csv",
		"file:///data.csv",
	]) {
		const result = await app.run(access, url);
		assert(result.isError);
		assert.match(result.text, /只接受公开/);
	}
	const internal = await app.run(access, "http://private.example/data.csv");
	assert(internal.isError);
	assert.match(internal.text, /目标没有可公开访问的地址/);
	assert.deepEqual(app.paths, []);
	// A DNS-level rejection still spends the attempt, like page reading does.
	assert.equal(access?.budget.downloads, 1);
});

test("follows a redirect but rejects a redirect to a non-public target", async (t) => {
	const app = await start(t);
	const access = app.access();
	const ok = await app.run(access, "http://data.example/redirect");
	assert(!ok.isError);
	assert.match(ok.text, /downloads\/final/);
	assert.deepEqual(app.paths, ["/redirect", "/final"]);
	const bad = await app.run(access, "http://data.example/bad-redirect");
	assert(bad.isError);
	assert.match(bad.text, /重定向目标不是公开地址/);
});

test("truncates downloads beyond 20MB and reports the flag", async (t) => {
	const app = await start(t);
	const access = app.access();
	const result = await app.run(access, "http://data.example/big.bin");
	assert(!result.isError);
	assert.match(result.text, /已截断至 20MB/);
	const saved = await stat(join(app.workspaceDir, "downloads", "big.bin"));
	assert.equal(saved.size, 20 * 1024 * 1024);
});

test("reports upstream status and enforces authorization and failure latch", async (t) => {
	const app = await start(t);
	const access = app.access();
	const missing = await app.run(access, "http://data.example/missing");
	assert(missing.isError);
	assert.match(missing.text, /HTTP 404/);
	const denied = await app.run(undefined, "http://data.example/data.csv");
	assert(denied.isError);
	assert.match(denied.text, /未授权公开文件下载/);
	if (access) access.failed = true;
	const latched = await app.run(access, "http://data.example/data.csv");
	assert(latched.isError);
	assert.match(latched.text, /此前失败/);
	assert.deepEqual(app.paths, ["/missing"]);
});

async function start(t: TestContext) {
	const workspaceDir = await mkdtemp(join(tmpdir(), "assistant-fetch-"));
	const paths: string[] = [];
	const server = createServer((request, response) => {
		paths.push(request.url ?? "/");
		switch (request.url) {
			case "/data.csv":
				response.setHeader("Content-Type", "text/csv");
				response.end(body);
				return;
			case "/redirect":
				response.writeHead(302, { Location: "/final" }).end();
				return;
			case "/final":
				response.end("final content");
				return;
			case "/bad-redirect":
				response.writeHead(302, { Location: "http://127.0.0.1/" }).end();
				return;
			case "/big.bin": {
				response.setHeader("Content-Type", "application/octet-stream");
				const chunk = Buffer.alloc(1024 * 1024, 97);
				for (let index = 0; index < 21; index++) response.write(chunk);
				response.end();
				return;
			}
			default:
				response.writeHead(404).end();
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	t.after(async () => {
		await close(server);
		await rm(workspaceDir, { recursive: true, force: true });
	});
	const lookupHost: FetchLookup = async (hostname) =>
		hostname === "private.example" ? [{ address: "10.0.0.5", family: 4 }] : publicAddress;
	let current: SearchAccess | undefined;
	const tool = fetchUrlTool(
		workspaceDir,
		() => current,
		lookupHost,
		(url) => httpRequest(`http://127.0.0.1:${port}${url.pathname}${url.search}`),
	);
	return {
		paths,
		workspaceDir,
		access: () => {
			current = searchAccess("下载公开数据文件", () => true, new AbortController().signal);
			assert(current);
			return current;
		},
		async run(access: SearchAccess | undefined, url: string) {
			current = access;
			// Standalone invocation: the session runtime context is not needed by this tool.
			const execute = tool.execute as (id: string, params: { url: string }) => ReturnType<typeof tool.execute>;
			const result = await execute("call-1", { url });
			return {
				text: result.content.map((item) => (item.type === "text" ? item.text : "")).join(""),
				isError: result.isError,
			};
		},
	};
}

function close(server: Server): Promise<void> {
	return new Promise((resolve) => {
		server.close(() => resolve());
		server.closeAllConnections();
	});
}
