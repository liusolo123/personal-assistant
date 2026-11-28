// Verifies assistant output files: export_file, Typst PDF compilation, HTTP/CSP, leases, and browser preview.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	InMemoryCredentialStore,
	type Message,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { listenMainThread } from "../src/main-thread/http.ts";
import { outputFileLimit } from "../src/main-thread/output-formats.ts";
import { openPiSession } from "../src/main-thread/pi-session.ts";
import { listenSharedWeb } from "../src/main-thread/shared-web.ts";
import { SharedWebAuthStore } from "../src/main-thread/shared-web-auth-store.ts";
import { ThreadDirectory } from "../src/main-thread/thread-directory.ts";
import { Browser, CHROMIUM } from "./browser-support.ts";
import { markPersonaInitialized } from "./persona-support.ts";

type OutputItem = { id: string; name: string; format: "md" | "html" | "pdf"; size: number; deleted: boolean };
type Snapshot = {
	threadId: string;
	requests: {
		seq: number;
		requestId: string;
		status: string;
		user: { id: string | null; text: string };
		replies: { id: string; text: string }[];
		outputs?: OutputItem[];
	}[];
};

function findRealTypst(): string | undefined {
	if (process.env.ASSISTANT_TYPST_BIN) return process.env.ASSISTANT_TYPST_BIN;
	try {
		return execFileSync("which", ["typst"], { encoding: "utf8" }).trim() || undefined;
	} catch {
		return undefined;
	}
}

const realTypst = findRealTypst();

async function tempDir(t: TestContext, prefix = "assistant-outputs-"): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	markPersonaInitialized(dir);
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

async function reserveLoopbackPort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	const port = addr && typeof addr === "object" ? addr.port : 0;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}

async function createMockTypst(dir: string): Promise<string> {
	const bin = join(dir, "mock-typst.mjs");
	const script = `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const inputPath = args.at(-2);
const outputPath = args.at(-1);
const source = readFileSync(inputPath, "utf8");
if (source.includes("TRIGGER_TIMEOUT")) {
	await new Promise((r) => setTimeout(r, 3000));
}
if (source.includes("TRIGGER_SYNTAX_ERROR")) {
	process.stderr.write("error: " + inputPath + ":3:1: unclosed delimiter\\n");
	process.exit(1);
}
writeFileSync(outputPath, "%PDF-1.4\\n%mock-typst\\n" + source.slice(0, 64));
`;
	writeFileSync(bin, script, { mode: 0o755 });
	chmodSync(bin, 0o755);
	return bin;
}

type PlanHandler = (
	text: string,
	toolResults: { isError?: boolean; text: string }[],
	messages: readonly Message[],
) => ReturnType<typeof fauxAssistantMessage>;

function createOpenSession(dataDir: string, plan: PlanHandler) {
	return async (
		manager: Parameters<NonNullable<Parameters<typeof ThreadDirectory.open>[0]["openSession"]>>[0],
		_id: string,
		tool: Parameters<NonNullable<Parameters<typeof ThreadDirectory.open>[0]["openSession"]>>[2],
		history: Parameters<NonNullable<Parameters<typeof ThreadDirectory.open>[0]["openSession"]>>[3],
		memory: Parameters<NonNullable<Parameters<typeof ThreadDirectory.open>[0]["openSession"]>>[4],
		goals: Parameters<NonNullable<Parameters<typeof ThreadDirectory.open>[0]["openSession"]>>[5],
		search: Parameters<NonNullable<Parameters<typeof ThreadDirectory.open>[0]["openSession"]>>[6],
		output: Parameters<NonNullable<Parameters<typeof ThreadDirectory.open>[0]["openSession"]>>[7],
	) => {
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
				const userIndex = messages.findLastIndex((m) => m.role === "user");
				const user = messages[userIndex];
				assert(user && user.role === "user");
				const text =
					typeof user.content === "string"
						? user.content
						: user.content
								.filter((p): p is { type: "text"; text: string } => p.type === "text")
								.map((p) => p.text)
								.join("\n");
				const results = messages
					.slice(userIndex + 1)
					.filter((m) => m.role === "toolResult")
					.map((m) => ({
						isError: m.isError,
						text: m.content.map((c) => (c.type === "text" ? c.text : "")).join(""),
					}));
				return plan(text, results, messages);
			}),
		);
		const customTools = [tool, history.tool, memory.tool, ...goals.tools, ...search, output];
		return openPiSession(manager, {
			agentDir: join(dataDir, "pi"),
			modelRuntime: runtime,
			model: faux.getModel(),
			customTools,
			tools: customTools.map(({ name }) => name),
		});
	};
}

async function waitFor<T>(read: () => Promise<T>, ready: (value: T) => boolean, timeoutMs = 8_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await read();
		if (ready(value)) return value;
		assert(Date.now() < deadline, "timed out waiting for condition");
		await setTimeout(20);
	}
}

async function submitAndWait(
	baseUrl: string,
	requestId: string,
	text: string,
	threadId = "main",
	headers: Record<string, string> = {},
) {
	const path = threadId === "main" ? "/api/main" : `/api/threads/${threadId}`;
	const res = await fetch(`${baseUrl}${path}/messages`, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: JSON.stringify({ requestId, text }),
	});
	assert.equal(res.status, 202, await res.clone().text());
	return waitFor(
		async () => {
			const snap = await fetch(`${baseUrl}${path}`, { headers });
			assert.equal(snap.status, 200);
			return (await snap.json()) as Snapshot;
		},
		(snap) => {
			const row = snap.requests.find((r) => r.requestId === requestId);
			return (
				row !== undefined && (row.status === "completed" || row.status === "failed" || row.status === "interrupted")
			);
		},
	);
}

describe("assistant output files", () => {
	test("generates md, html, pdf (markdown & typst), deduplicates names, versions across turns, and enforces headers", async (t) => {
		const dir = await tempDir(t);
		const typstBin = await createMockTypst(dir);
		const seenContexts: (readonly Message[])[] = [];

		const directory = await ThreadDirectory.open({
			dataDir: dir,
			onFatal: (err) => {
				throw err;
			},
			typst: { bin: typstBin },
			openSession: createOpenSession(dir, (text, results, messages) => {
				seenContexts.push(messages);
				if (text.includes("生成三类文件")) {
					if (results.length === 0) {
						return fauxAssistantMessage([
							fauxToolCall("export_file", { filename: "notes", format: "md", content: "# 笔记\n\n内容" }),
							fauxToolCall("export_file", {
								filename: "page.html",
								format: "html",
								content: "<!doctype html><html><body><h1>Hi</h1></body></html>",
							}),
							fauxToolCall("export_file", {
								filename: "report.pdf",
								format: "pdf",
								content: "# 周报\n\n- 完成测试",
							}),
							fauxToolCall("export_file", {
								filename: "report.pdf",
								format: "pdf",
								sourceFormat: "typst",
								content: "= 精细排版\nHello",
							}),
						]);
					}
					return fauxAssistantMessage("已生成全部文件。");
				}
				if (text.includes("修改第二版")) {
					if (results.length === 0) {
						return fauxAssistantMessage([
							fauxToolCall("export_file", {
								filename: "report.pdf",
								format: "pdf",
								content: "# 周报 v2",
							}),
						]);
					}
					return fauxAssistantMessage("已生成新版本。");
				}
				return fauxAssistantMessage("普通回复");
			}),
		});
		t.after(() => directory.close());
		const server = await listenMainThread(directory, 0);
		t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
		const addr = server.address();
		assert(addr && typeof addr === "object");
		const baseUrl = `http://127.0.0.1:${addr.port}`;

		const snap1 = await submitAndWait(baseUrl, "req-out-1", "生成三类文件");
		const req1 = snap1.requests.find((r) => r.requestId === "req-out-1");
		assert(req1?.outputs);
		assert.equal(req1.outputs.length, 4);
		assert.deepEqual(
			req1.outputs.map((o) => ({ name: o.name, format: o.format, deleted: o.deleted })),
			[
				{ name: "notes.md", format: "md", deleted: false },
				{ name: "page.html", format: "html", deleted: false },
				{ name: "report.pdf", format: "pdf", deleted: false },
				{ name: "report (2).pdf", format: "pdf", deleted: false },
			],
		);

		// Download headers for PDF
		const pdfOut = req1.outputs[2];
		const pdfRes = await fetch(`${baseUrl}/api/main/outputs/${pdfOut.id}`);
		assert.equal(pdfRes.status, 200);
		assert.equal(pdfRes.headers.get("content-type"), "application/pdf");
		assert.match(pdfRes.headers.get("content-disposition") ?? "", /^attachment; filename\*=UTF-8''report\.pdf$/);
		assert.equal(pdfRes.headers.get("x-content-type-options"), "nosniff");
		assert.equal(pdfRes.headers.get("content-security-policy"), "default-src 'none'; sandbox");
		assert.equal(pdfRes.headers.get("cache-control"), "private, no-store");
		const pdfText = await pdfRes.text();
		assert.ok(pdfText.startsWith("%PDF-1.4"));

		// Preview disallowed on non-HTML
		const badPreview = await fetch(`${baseUrl}/api/main/outputs/${pdfOut.id}?preview=1`);
		assert.equal(badPreview.status, 400);

		// Preview headers on HTML
		const htmlOut = req1.outputs[1];
		const previewRes = await fetch(`${baseUrl}/api/main/outputs/${htmlOut.id}?preview=1`);
		assert.equal(previewRes.status, 200);
		assert.match(previewRes.headers.get("content-disposition") ?? "", /^inline; filename\*=UTF-8''page\.html$/);
		const csp = previewRes.headers.get("content-security-policy") ?? "";
		assert.ok(csp.includes("sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox"));
		assert.ok(!csp.includes("allow-same-origin"));
		assert.ok(csp.includes("default-src 'none'"));

		// Turn 2: new version does not overwrite Turn 1
		const snap2 = await submitAndWait(baseUrl, "req-out-2", "修改第二版");
		const req2 = snap2.requests.find((r) => r.requestId === "req-out-2");
		assert.equal(req2?.outputs?.length, 1);
		assert.equal(req2?.outputs?.[0].name, "report.pdf");
		assert.notEqual(req2?.outputs?.[0].id, pdfOut.id);

		// Verify previous output files were NOT injected into subsequent user message context
		const lastTurnUser = [...(seenContexts.at(-1) ?? [])].reverse().find((m) => m.role === "user");
		const lastUserJson = JSON.stringify(lastTurnUser);
		assert.ok(!lastUserJson.includes("%PDF-1.4"));
		assert.ok(!lastUserJson.includes("<!doctype html>"));
		assert.ok(!lastUserJson.includes(pdfOut.id));
	});

	test("publishes valid workspace files and blocks traversal, symlinks, bad magic, size, and count limits", async (t) => {
		const dir = await tempDir(t);
		const wsDir = join(dir, "workspaces", "main");
		mkdirSync(wsDir, { recursive: true });
		writeFileSync(join(wsDir, "ok.pdf"), "%PDF-1.7\nvalid-body");
		writeFileSync(join(wsDir, "fake.pdf"), "NOT_A_PDF");
		writeFileSync(join(wsDir, "big.md"), Buffer.alloc(outputFileLimit + 1, "a"));
		const outside = join(dir, "secret.md");
		writeFileSync(outside, "top-secret");
		symlinkSync(outside, join(wsDir, "escape.md"));

		let finalResults: { isError?: boolean; text: string }[] = [];
		const directory = await ThreadDirectory.open({
			dataDir: dir,
			enableWorkspaceTools: true,
			onFatal: (err) => {
				throw err;
			},
			openSession: createOpenSession(dir, (_text, results) => {
				const calls = [
					fauxToolCall("export_file", { filename: "ok.pdf", format: "pdf", workspacePath: "ok.pdf" }),
					fauxToolCall("export_file", { filename: "trav.md", format: "md", workspacePath: "../../secret.md" }),
					fauxToolCall("export_file", { filename: "sym.md", format: "md", workspacePath: "escape.md" }),
					fauxToolCall("export_file", { filename: "bad.exe", format: "md", content: "hi" }),
					fauxToolCall("export_file", { filename: "fake.pdf", format: "pdf", workspacePath: "fake.pdf" }),
					fauxToolCall("export_file", { filename: "big.md", format: "md", workspacePath: "big.md" }),
					fauxToolCall("export_file", { filename: "f2.md", format: "md", content: "2" }),
					fauxToolCall("export_file", { filename: "f3.md", format: "md", content: "3" }),
					fauxToolCall("export_file", { filename: "f4.md", format: "md", content: "4" }),
					fauxToolCall("export_file", { filename: "f5.md", format: "md", content: "5" }),
					fauxToolCall("export_file", { filename: "f6.md", format: "md", content: "6" }),
				];
				if (results.length < calls.length) return fauxAssistantMessage([calls[results.length]]);
				finalResults = results;
				return fauxAssistantMessage("done");
			}),
		});
		t.after(() => directory.close());
		const server = await listenMainThread(directory, 0);
		t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
		const addr = server.address();
		assert(addr && typeof addr === "object");
		const baseUrl = `http://127.0.0.1:${addr.port}`;

		const snap = await submitAndWait(baseUrl, "req-sec-1", "test limits");
		const req = snap.requests.find((r) => r.requestId === "req-sec-1");
		assert.equal(req?.outputs?.length, 5);
		assert.deepEqual(
			req?.outputs?.map((o) => o.name),
			["ok.pdf", "f2.md", "f3.md", "f4.md", "f5.md"],
		);
		assert.equal(finalResults[0].isError, false);
		assert.equal(finalResults[1].isError, true); // traversal
		assert.equal(finalResults[2].isError, true); // symlink escape
		assert.equal(finalResults[3].isError, true); // bad.exe
		assert.equal(finalResults[4].isError, true); // fake.pdf
		assert.equal(finalResults[5].isError, true); // > 15 MiB
		assert.equal(finalResults[10].isError, true); // 6th file
	});

	test("typst self-heals syntax errors with sanitized stderr, handles timeout, and degrades when unconfigured", async (t) => {
		const dir = await tempDir(t);
		const typstBin = await createMockTypst(dir);
		const sawErrors: string[] = [];

		const directory = await ThreadDirectory.open({
			dataDir: dir,
			onFatal: (err) => {
				throw err;
			},
			typst: { bin: typstBin, timeoutMs: 800 },
			openSession: createOpenSession(dir, (text, results) => {
				for (const r of results) {
					if (r.isError && !sawErrors.includes(r.text)) sawErrors.push(r.text);
				}
				if (text.includes("自愈")) {
					if (results.length === 0) {
						return fauxAssistantMessage([
							fauxToolCall("export_file", {
								filename: "heal.pdf",
								format: "pdf",
								sourceFormat: "typst",
								content: "TRIGGER_SYNTAX_ERROR",
							}),
						]);
					}
					if (results.length === 1) {
						return fauxAssistantMessage([
							fauxToolCall("export_file", {
								filename: "heal.pdf",
								format: "pdf",
								sourceFormat: "typst",
								content: "= Fixed",
							}),
						]);
					}
					return fauxAssistantMessage("修正完成");
				}
				if (text.includes("超时")) {
					if (results.length === 0) {
						return fauxAssistantMessage([
							fauxToolCall("export_file", {
								filename: "slow.pdf",
								format: "pdf",
								sourceFormat: "typst",
								content: "TRIGGER_TIMEOUT",
							}),
						]);
					}
					return fauxAssistantMessage("超时已处理");
				}
				return fauxAssistantMessage("ok");
			}),
		});
		t.after(() => directory.close());
		const server = await listenMainThread(directory, 0);
		t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
		const addr = server.address();
		assert(addr && typeof addr === "object");
		const baseUrl = `http://127.0.0.1:${addr.port}`;

		const snap1 = await submitAndWait(baseUrl, "req-heal-1", "自愈测试");
		assert.equal(snap1.requests[0].outputs?.length, 1);
		assert.equal(snap1.requests[0].outputs?.[0].name, "heal.pdf");
		assert.ok(sawErrors[0].includes("<work>"));
		assert.ok(!sawErrors[0].includes(tmpdir()));

		await submitAndWait(baseUrl, "req-to-1", "超时测试");
		assert.ok(sawErrors[1].includes("超时"));

		// Unconfigured typst: starts fine, text-to-pdf returns unavailable error
		const dir2 = await tempDir(t, "assistant-notypst-");
		let notypstErr = "";
		const dirNoTypst = await ThreadDirectory.open({
			dataDir: dir2,
			onFatal: (err) => {
				throw err;
			},
			typst: { bin: "" },
			openSession: createOpenSession(dir2, (_text, results) => {
				if (results.length === 1) {
					notypstErr = results[0].text;
					return fauxAssistantMessage("未配置 Typst");
				}
				return fauxAssistantMessage([
					fauxToolCall("export_file", { filename: "a.pdf", format: "pdf", content: "# Hello" }),
				]);
			}),
		});
		t.after(() => dirNoTypst.close());
		const srv2 = await listenMainThread(dirNoTypst, 0);
		t.after(() => new Promise<void>((resolve) => srv2.close(() => resolve())));
		const addr2 = srv2.address();
		assert(addr2 && typeof addr2 === "object");
		await submitAndWait(`http://127.0.0.1:${addr2.port}`, "req-nt-1", "pdf");
		assert.ok(notypstErr.includes("未配置 Typst"));
	});

	test("retains outputs on failed turn, skips resend cloning, enforces archive/lease/restart/orphan cleanup", async (t) => {
		const dir = await tempDir(t);
		let crashedOnce = false;
		const openDir = () =>
			ThreadDirectory.open({
				dataDir: dir,
				onFatal: (err) => {
					throw err;
				},
				openSession: createOpenSession(dir, (text, results) => {
					if (!crashedOnce && text.includes("中断前产出") && results.length === 0) {
						return fauxAssistantMessage([
							fauxToolCall("export_file", { filename: "kept.md", format: "md", content: "# Kept" }),
						]);
					}
					if (!crashedOnce && text.includes("中断前产出") && results.length === 1) {
						crashedOnce = true;
						throw new Error("simulated upstream crash");
					}
					return fauxAssistantMessage("重发后的正常回复");
				}),
			});

		let directory: ThreadDirectory | undefined = await openDir();
		let server: ReturnType<typeof listenMainThread> extends Promise<infer S> ? S | undefined : never =
			await listenMainThread(directory, 0);
		t.after(async () => {
			const s = server;
			const d = directory;
			server = undefined;
			directory = undefined;
			if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
			if (d) await d.close();
		});
		let addr = server.address();
		assert(addr && typeof addr === "object");
		let baseUrl = `http://127.0.0.1:${addr.port}`;

		const createRes = await fetch(`${baseUrl}/api/threads`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "旁聊产出" }),
		});
		const { id: threadId } = (await createRes.json()) as { id: string };
		const snapFail = await submitAndWait(baseUrl, "req-fail-1", "中断前产出", threadId);
		const failRow = snapFail.requests.find((r) => r.requestId === "req-fail-1");
		assert.equal(failRow?.status, "failed");
		assert.equal(failRow?.outputs?.length, 1);
		const outputId = failRow?.outputs?.[0].id ?? "";

		// Resend does NOT clone output files
		const resendRes = await fetch(`${baseUrl}/api/threads/${threadId}/resend`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ requestId: "req-resend-1", sourceRequestId: "req-fail-1" }),
		});
		assert.equal(resendRes.status, 202);
		const snapResend = await waitFor(
			async () => (await (await fetch(`${baseUrl}/api/threads/${threadId}`)).json()) as Snapshot,
			(s) => s.requests.find((r) => r.requestId === "req-resend-1")?.status === "completed",
		);
		const resendRow = snapResend.requests.find((r) => r.requestId === "req-resend-1");
		assert.equal(resendRow?.outputs ?? undefined, undefined);

		// Archived side thread: GET allowed, DELETE 409
		assert.equal(
			(
				await fetch(`${baseUrl}/api/threads/${threadId}/archive`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: "{}",
				})
			).status,
			200,
		);
		assert.equal((await fetch(`${baseUrl}/api/threads/${threadId}/outputs/${outputId}`)).status, 200);
		assert.equal(
			(await fetch(`${baseUrl}/api/threads/${threadId}/outputs/${outputId}`, { method: "DELETE" })).status,
			409,
		);
		assert.equal(
			(
				await fetch(`${baseUrl}/api/threads/${threadId}/restore`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: "{}",
				})
			).status,
			200,
		);

		// Lease conflict while open
		const threadObj = await directory.thread(threadId);
		assert(threadObj);
		const lease = threadObj.outputs.open(outputId);
		assert(lease);
		assert.equal(
			(await fetch(`${baseUrl}/api/threads/${threadId}/outputs/${outputId}`, { method: "DELETE" })).status,
			409,
		);
		lease.release();

		// Restart persistence & orphan directory cleanup
		const orphanDir = join(dir, "threads", threadId, "output-files", "orphan-id");
		mkdirSync(orphanDir, { recursive: true });
		writeFileSync(join(orphanDir, "junk.txt"), "junk");
		const prevServer = server;
		const prevDirectory = directory;
		server = undefined;
		directory = undefined;
		if (prevServer) await new Promise<void>((resolve) => prevServer.close(() => resolve()));
		if (prevDirectory) await prevDirectory.close();

		directory = await openDir();
		server = await listenMainThread(directory, 0);
		addr = server.address();
		assert(addr && typeof addr === "object");
		baseUrl = `http://127.0.0.1:${addr.port}`;

		assert.equal((await fetch(`${baseUrl}/api/threads/${threadId}/outputs/${outputId}`)).status, 200);
		assert.equal(existsSync(orphanDir), false);

		// Listen to SSE for output-deleted
		const sseAbort = new AbortController();
		t.after(() => sseAbort.abort());
		const sseRes = await fetch(`${baseUrl}/api/threads/${threadId}/events`, { signal: sseAbort.signal });
		assert.equal(sseRes.status, 200);
		const reader = sseRes.body?.getReader();
		assert(reader);

		const delRes = await fetch(`${baseUrl}/api/threads/${threadId}/outputs/${outputId}`, { method: "DELETE" });
		assert.equal(delRes.status, 200);
		assert.equal((await fetch(`${baseUrl}/api/threads/${threadId}/outputs/${outputId}`)).status, 404);

		let sawEvent = false;
		const decoder = new TextDecoder();
		let buf = "";
		const deadline = Date.now() + 3000;
		while (!sawEvent && Date.now() < deadline) {
			const { value, done } = await reader.read();
			if (done) break;
			buf += decoder.decode(value, { stream: true });
			if (buf.includes("event: output-deleted") && buf.includes(outputId)) sawEvent = true;
		}
		assert.equal(sawEvent, true);
		sseAbort.abort();
	});

	test("enforces 401 unauthenticated and cross-account isolation", async (t) => {
		const dir = await tempDir(t);
		const authDir = join(dir, "auth");
		const dirA = join(dir, "a");
		const dirB = join(dir, "b");
		mkdirSync(authDir, { recursive: true });
		mkdirSync(dirA, { recursive: true });
		mkdirSync(dirB, { recursive: true });

		const tdA = await ThreadDirectory.open({
			dataDir: dirA,
			onFatal: (e) => {
				throw e;
			},
			openSession: createOpenSession(dirA, (_text, results) => {
				if (results.length === 0) {
					return fauxAssistantMessage([
						fauxToolCall("export_file", { filename: "priv.md", format: "md", content: "secret-for-a" }),
					]);
				}
				return fauxAssistantMessage("ok");
			}),
		});
		const tdB = await ThreadDirectory.open({
			dataDir: dirB,
			onFatal: (e) => {
				throw e;
			},
		});
		t.after(() => Promise.all([tdA.close(), tdB.close()]));

		const sockA = join(dir, "a.sock");
		const sockB = join(dir, "b.sock");
		const srvA = await listenMainThread(tdA, sockA, undefined, { trustProxyAuth: true });
		const srvB = await listenMainThread(tdB, sockB, undefined, { trustProxyAuth: true });
		t.after(() =>
			Promise.all([
				new Promise<void>((r) => srvA.close(() => r())),
				new Promise<void>((r) => srvB.close(() => r())),
			]),
		);

		const authStore = new SharedWebAuthStore(join(authDir, "auth.db"));
		t.after(() => authStore.close());
		await authStore.setPassword("assistant", "passA12345");
		await authStore.setPassword("lxy", "passB12345");

		const port = await reserveLoopbackPort();
		const origin = `http://127.0.0.1:${port}`;
		const sharedSrv = await listenSharedWeb(
			authStore,
			origin,
			new Map([
				["assistant", sockA],
				["lxy", sockB],
			]),
			port,
		);
		t.after(() => new Promise<void>((r) => sharedSrv.close(() => r())));

		assert.equal((await fetch(`${origin}/_session/anything/api/main/outputs/some-id`)).status, 401);

		const login = async (username: string, password: string) => {
			const res = await fetch(`${origin}/login`, {
				method: "POST",
				headers: { origin, "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ username, password, next: "/" }),
				redirect: "manual",
			});
			assert.equal(res.status, 303);
			const cookie = res.headers.get("set-cookie")?.split(";")[0] ?? "";
			const loc = res.headers.get("location") ?? "/";
			const page = await fetch(`${origin}${loc}`, { headers: { Cookie: cookie } });
			const html = await page.text();
			const binding = /name="assistant-session" content="([^"]+)"/.exec(html)?.[1] ?? "";
			assert(binding);
			return { cookie, prefix: `/_session/${binding}` };
		};

		const sesA = await login("assistant", "passA12345");
		const sesB = await login("lxy", "passB12345");

		const snapA = await submitAndWait(`${origin}${sesA.prefix}`, "req-priv-1", "create", "main", {
			origin,
			Cookie: sesA.cookie,
		});
		const outId = snapA.requests[0].outputs?.[0].id ?? "";
		assert(outId);

		assert.equal(
			(await fetch(`${origin}${sesA.prefix}/api/main/outputs/${outId}`, { headers: { Cookie: sesA.cookie } }))
				.status,
			200,
		);
		assert.equal(
			(await fetch(`${origin}${sesB.prefix}/api/main/outputs/${outId}`, { headers: { Cookie: sesB.cookie } }))
				.status,
			404,
		);
		assert.equal(
			(
				await fetch(`${origin}${sesB.prefix}/api/main/outputs/${outId}`, {
					method: "DELETE",
					headers: { origin, Cookie: sesB.cookie },
				})
			).status,
			404,
		);
	});

	test("real typst compiles Chinese Markdown to valid PDF", { skip: !realTypst }, async (t) => {
		const dir = await tempDir(t);
		const directory = await ThreadDirectory.open({
			dataDir: dir,
			onFatal: (e) => {
				throw e;
			},
			typst: { bin: realTypst },
			openSession: createOpenSession(dir, (_text, results) => {
				if (results.length === 0) {
					return fauxAssistantMessage([
						fauxToolCall("export_file", {
							filename: "zh-report.pdf",
							format: "pdf",
							content:
								"# 中文周报\n\n本周完成**核心功能**，包含表格：\n\n| 项目 | 状态 |\n| --- | --- |\n| 导出 | 已完成 |",
						}),
					]);
				}
				return fauxAssistantMessage("完成");
			}),
		});
		t.after(() => directory.close());
		const server = await listenMainThread(directory, 0);
		t.after(() => new Promise<void>((r) => server.close(() => r())));
		const addr = server.address();
		assert(addr && typeof addr === "object");
		const baseUrl = `http://127.0.0.1:${addr.port}`;

		const snap = await submitAndWait(baseUrl, "req-real-typst", "zh");
		const out = snap.requests[0].outputs?.[0];
		assert(out);
		const res = await fetch(`${baseUrl}/api/main/outputs/${out.id}`);
		const bytes = Buffer.from(await res.arrayBuffer());
		assert.equal(bytes.toString("ascii", 0, 5), "%PDF-");
	});

	test(
		"browser E2E: renders outputs, isolates HTML sandbox preview, unmounts iframe, and deletes output",
		{ skip: !CHROMIUM, timeout: 15_000 },
		async (t) => {
			const dir = await tempDir(t);
			const htmlContent = `<!doctype html>
<html>
<head><style>body { font-family: sans-serif; }</style></head>
<body>
<h1 id="title">Interactive Report</h1>
<button id="inc" type="button">Count: 0</button>
<p id="sec"></p>
<script>
let count = 0;
const btn = document.getElementById("inc");
btn.addEventListener("click", () => {
	count++;
	btn.textContent = "Count: " + count;
	window.parent.postMessage({ type: "inc-clicked", text: btn.textContent }, "*");
});
window.addEventListener("message", (event) => {
	if (event.data && event.data.type === "trigger-click") btn.click();
});
(async () => {
	const results = [];
	try { void window.parent.document.title; results.push("parent:leaked"); } catch { results.push("parent:blocked"); }
	try { void document.cookie; results.push("cookie:" + (document.cookie || "empty")); } catch { results.push("cookie:blocked"); }
	try {
		const res = await fetch("/api/threads");
		results.push("fetch:" + res.status);
	} catch {
		results.push("fetch:blocked");
	}
	const summary = results.join("|");
	document.getElementById("sec").textContent = summary;
	window.parent.postMessage({ type: "sandbox-ready", summary }, "*");
})();
</script>
</body>
</html>`;

			const directory = await ThreadDirectory.open({
				dataDir: dir,
				onFatal: (e) => {
					throw e;
				},
				openSession: createOpenSession(dir, (_text, results) => {
					if (results.length === 0) {
						return fauxAssistantMessage([
							fauxToolCall("export_file", { filename: "dashboard.html", format: "html", content: htmlContent }),
							fauxToolCall("export_file", { filename: "summary.md", format: "md", content: "# Summary" }),
						]);
					}
					return fauxAssistantMessage("已为你生成交互看板与摘要。");
				}),
			});
			t.after(() => directory.close());
			const server = await listenMainThread(directory, 0);
			t.after(
				() =>
					new Promise<void>((r) => {
						server.closeAllConnections();
						server.close(() => r());
					}),
			);
			const addr = server.address();
			assert(addr && typeof addr === "object");
			const baseUrl = `http://127.0.0.1:${addr.port}`;

			const browser = await Browser.start();
			t.after(() => browser.close());
			await browser.setViewport(1280, 800);
			await browser.open(baseUrl);
			await browser.waitFor(
				`Boolean(document.querySelector("#empty") && !document.querySelector("#empty").hidden)`,
				5000,
				"chat ready",
			);

			await browser.evaluate(`(() => {
				const input = document.querySelector("#message");
				const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
				setter.call(input, "生成看板");
				input.dispatchEvent(new Event("input", { bubbles: true }));
				document.querySelector("#composer").requestSubmit();
			})()`);

			await waitFor(
				() => browser.evaluate<number>("document.querySelectorAll('.output-entry').length"),
				(count) => count === 2,
			);

			const labels = await browser.evaluate<string[]>(
				"Array.from(document.querySelectorAll('.output-badge')).map((el) => el.textContent)",
			);
			assert.deepEqual(labels, ["HTML", "MD"]);

			// Open HTML preview and listen for postMessage from sandboxed iframe
			await browser.evaluate(`(() => {
				window.__sandboxEvents = [];
				window.addEventListener("message", (event) => {
					if (event.data && typeof event.data.type === "string") window.__sandboxEvents.push(event.data);
				});
				document.querySelector('button[aria-label="预览 dashboard.html"]').click();
			})()`);
			await waitFor(
				() =>
					browser.evaluate<string>(
						`window.__sandboxEvents.find((e) => e.type === "sandbox-ready")?.summary ?? ""`,
					),
				(txt) => txt.includes("parent:blocked"),
			);
			const contentDocNull = await browser.evaluate<boolean>(
				`document.querySelector('#output-preview-frame')?.contentDocument === null`,
			);
			assert.equal(contentDocNull, true);
			const secText = await browser.evaluate<string>(
				`window.__sandboxEvents.find((e) => e.type === "sandbox-ready").summary`,
			);
			assert.ok(secText.includes("parent:blocked"));
			assert.ok(secText.includes("cookie:blocked") || secText.includes("cookie:empty"));
			assert.ok(secText.includes("fetch:blocked"));

			// Verify interactive script inside sandbox works
			await browser.evaluate(
				`document.querySelector('#output-preview-frame').contentWindow.postMessage({ type: "trigger-click" }, "*")`,
			);
			await waitFor(
				() => browser.evaluate<string>(`window.__sandboxEvents.find((e) => e.type === "inc-clicked")?.text ?? ""`),
				(txt) => txt === "Count: 1",
			);

			// Close preview and verify iframe is unmounted
			await browser.evaluate(`document.querySelector('#output-preview-close').click()`);
			const frameExists = await browser.evaluate<boolean>(
				`Boolean(document.querySelector('#output-preview-frame'))`,
			);
			assert.equal(frameExists, false);

			// Narrow screen (390x844) check: no horizontal overflow
			await browser.setViewport(390, 844);
			const overflow = await browser.evaluate<boolean>(`document.documentElement.scrollWidth > window.innerWidth`);
			assert.equal(overflow, false);

			// Delete MD output via confirmation modal
			await browser.evaluate(`document.querySelector('button[aria-label="删除 summary.md"]').click()`);
			await waitFor(
				() => browser.evaluate<boolean>(`Boolean(document.querySelector('#output-delete-dialog[open]'))`),
				Boolean,
			);
			const dialogText = await browser.evaluate<string>(
				`document.querySelector('#output-delete-dialog').textContent`,
			);
			assert.ok(dialogText.includes("旧备份"));
			await browser.evaluate(`document.querySelector('#output-delete-confirm').click()`);
			await waitFor(
				() =>
					browser.evaluate<string[]>(
						`Array.from(document.querySelectorAll('.output-meta')).map((el) => el.textContent)`,
					),
				(metas) => metas.includes("文件已删除"),
			);
		},
	);
});
