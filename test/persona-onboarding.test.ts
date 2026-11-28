// Verifies the one-time persona onboarding, draft confirmation, manual override, and permanent lock (ADR 0040).
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	InMemoryCredentialStore,
	type Message,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { listenMainThread } from "../src/main-thread/http.ts";
import { openPiSession } from "../src/main-thread/pi-session.ts";
import { ThreadDirectory } from "../src/main-thread/thread-directory.ts";

type PersonaFields = {
	userAddress: string;
	assistantName: string;
	stylePresets: string[];
	styleNotes: string;
	basePersona: string;
};
type DraftView = {
	id: string;
	threadId: string;
	requestId: string | null;
	fields: PersonaFields;
	keepDefault: boolean;
	status: string;
	reason: string | null;
};
type PersonaSnapshot = PersonaFields & {
	initialized: boolean;
	version: number;
	drafts: DraftView[];
};
type Request = {
	requestId: string;
	status: string;
	displayKind?: string;
	proactive?: unknown;
	user: { id: string | null; text: string | null };
	replies: { text: string }[];
};
type Snapshot = { requests: Request[] };
type ToolResult = { isError?: boolean; text: string };

type PlanHandler = (
	text: string,
	results: ToolResult[],
	messages: readonly Message[],
) => ReturnType<typeof fauxAssistantMessage>;

type DraftArgs = {
	userAddress?: string;
	assistantName?: string;
	stylePresets?: string[];
	styleNotes?: string;
	basePersona?: string;
	keepDefault?: boolean;
};

const draftCall = (fields: DraftArgs) => fauxAssistantMessage([fauxToolCall("submit_persona_draft", fields)]);

function createOpenSession(dataDir: string, plan: PlanHandler) {
	return async (
		manager: Parameters<NonNullable<Parameters<typeof ThreadDirectory.open>[0]["openSession"]>>[0],
		_id: string,
		_tool: Parameters<NonNullable<Parameters<typeof ThreadDirectory.open>[0]["openSession"]>>[2],
		_history: Parameters<NonNullable<Parameters<typeof ThreadDirectory.open>[0]["openSession"]>>[3],
		_memory: Parameters<NonNullable<Parameters<typeof ThreadDirectory.open>[0]["openSession"]>>[4],
		_goals: Parameters<NonNullable<Parameters<typeof ThreadDirectory.open>[0]["openSession"]>>[5],
		_search: Parameters<NonNullable<Parameters<typeof ThreadDirectory.open>[0]["openSession"]>>[6],
		_output: Parameters<NonNullable<Parameters<typeof ThreadDirectory.open>[0]["openSession"]>>[7],
		_scheduledJobs: Parameters<NonNullable<Parameters<typeof ThreadDirectory.open>[0]["openSession"]>>[8],
		persona: Parameters<NonNullable<Parameters<typeof ThreadDirectory.open>[0]["openSession"]>>[9],
		personaDraft: Parameters<NonNullable<Parameters<typeof ThreadDirectory.open>[0]["openSession"]>>[10],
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
			Array.from({ length: 64 }, () => ({ messages }: { messages: readonly Message[] }) => {
				const userIndex = messages.findLastIndex((message) => message.role === "user");
				const user = messages[userIndex];
				assert(user && user.role === "user");
				const text =
					typeof user.content === "string"
						? user.content
						: user.content
								.filter((part): part is { type: "text"; text: string } => part.type === "text")
								.map((part) => part.text)
								.join("\n");
				const results = messages
					.slice(userIndex + 1)
					.filter((message) => message.role === "toolResult")
					.map((message) => ({
						isError: message.isError,
						text: message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
					}));
				return plan(text, results, messages);
			}),
		);
		const customTools = [personaDraft];
		return openPiSession(manager, {
			agentDir: join(dataDir, "pi"),
			modelRuntime: runtime,
			model: faux.getModel(),
			customTools,
			tools: customTools.map(({ name }) => name),
			extensions: [persona.extension],
		});
	};
}

async function start(t: TestContext, plan: PlanHandler) {
	const root = await mkdtemp(join(tmpdir(), "assistant-persona-onboarding-"));
	const directory = await ThreadDirectory.open({
		dataDir: root,
		onFatal: (error) => assert.fail(String(error)),
		proactive: { disableAutoStart: true },
		openSession: createOpenSession(root, plan),
	});
	const server = await listenMainThread(directory, 0);
	t.after(async () => {
		await new Promise<void>((done) => {
			server.close(() => done());
			server.closeAllConnections();
		});
		await directory.close();
		await rm(root, { recursive: true, force: true });
	});
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const api = async (path: string, init: RequestInit = {}, expected = 200) => {
		const response = await fetch(`${url}${path}`, { ...init, signal: AbortSignal.timeout(10_000) });
		assert.equal(response.status, expected, await response.clone().text());
		return response;
	};
	const json = async <T>(path: string, init?: RequestInit, expected?: number) =>
		(await (await api(path, init, expected)).json()) as T;
	const persona = () => json<PersonaSnapshot>("/api/persona");
	const main = () => json<Snapshot>("/api/main");
	const send = async (text: string) => {
		const requestId = `req-${Math.random().toString(16).slice(2, 10)}`;
		await api(
			"/api/main/messages",
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ requestId, text }),
			},
			202,
		);
		const row = await wait(async () => {
			const state = await main();
			return state.requests.find((item) => item.requestId === requestId && item.status === "completed");
		}, `reply for ${text}`);
		return { requestId, row };
	};
	return { root, url, api, json, persona, main, send };
}

test("onboarding writes one silent guide, drafts replace until confirmed, then the tool stays locked", async (t) => {
	const calls: { text: string; messages: readonly Message[] }[] = [];
	const { url, json, persona, main, send } = await start(t, (text, results, messages) => {
		calls.push({ text, messages });
		if (text.includes("定下来") || text.includes("再改一下")) {
			if (results.length === 0) {
				return text.includes("再改一下")
					? draftCall({ userAddress: "阿岚", assistantName: "小助二号", stylePresets: ["concise"] })
					: draftCall({
							userAddress: "阿岚",
							assistantName: "小助",
							stylePresets: ["warm", "concise"],
							styleNotes: "先给结论。",
							basePersona: "你是小助，陪我把事情理清。",
						});
			}
			return fauxAssistantMessage("草案已提交，等你点击确认。");
		}
		if (text.includes("以后请叫我老板")) {
			if (results.length === 0) return draftCall({ userAddress: "老板" });
			return fauxAssistantMessage("角色设定已锁定，请在右上角面板里修改。");
		}
		return fauxAssistantMessage("已收到");
	});

	// A side thread loads first without consuming the one-time guide.
	const side = await json<{ id: string }>(
		"/api/threads",
		{ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "旁聊" }) },
		201,
	);
	assert.deepEqual((await json<Snapshot>(`/api/threads/${side.id}`)).requests, []);
	assert.equal((await persona()).initialized, false);

	const first = await main();
	assert.equal(first.requests.length, 1);
	const guide = first.requests[0];
	assert.equal(guide.status, "completed");
	assert.equal(guide.displayKind, "persona_onboarding");
	assert.equal(guide.proactive, undefined);
	assert.equal(guide.user.id, null);
	assert.equal(guide.user.text, null);
	assert.match(guide.replies[0]?.text ?? "", /还没有为我配置角色设定/);

	// Repeated snapshots never append a second guide.
	assert.equal((await main()).requests.length, 1);
	assert.equal((await main()).requests.length, 1);
	const notifications = await json<{ unreadTotal: number }>("/api/notifications");
	assert.equal(notifications.unreadTotal, 0);

	// The model can submit a draft, which never takes effect before confirmation.
	const drafted = await send("帮我把称呼定下来");
	const beforeConfirm = await persona();
	assert.equal(beforeConfirm.initialized, false);
	assert.equal(beforeConfirm.version, 0);
	assert.equal(beforeConfirm.drafts.length, 1);
	const firstDraft = beforeConfirm.drafts[0];
	assert.equal(firstDraft.status, "pending");
	assert.equal(firstDraft.requestId, drafted.requestId);
	assert.equal(firstDraft.threadId, "main");
	assert.equal(firstDraft.fields.assistantName, "小助");
	assert.deepEqual(firstDraft.fields.stylePresets, ["warm", "concise"]);
	assert.equal((await main()).requests.find(({ requestId }) => requestId === drafted.requestId)?.status, "completed");

	// A newer draft automatically replaces the pending one.
	await send("再改一下称呼吧");
	const replaced = await persona();
	assert.equal(replaced.drafts.length, 2);
	const oldDraft = replaced.drafts.find(({ id }) => id === firstDraft.id);
	const newDraft = replaced.drafts.find(({ id }) => id !== firstDraft.id);
	assert.ok(oldDraft && newDraft);
	assert.equal(oldDraft.status, "superseded");
	assert.equal(oldDraft.reason, "replaced");
	assert.equal(newDraft.status, "pending");
	assert.equal(newDraft.fields.assistantName, "小助二号");

	const events = await openEvents(url, "/api/threads/events");
	await events.next("directory");
	const confirmed = await json<PersonaSnapshot>(`/api/persona/drafts/${newDraft.id}/confirm`, { method: "POST" });
	assert.equal(confirmed.initialized, true);
	assert.equal(confirmed.version, 1);
	assert.equal(confirmed.assistantName, "小助二号");
	assert.equal(confirmed.drafts.find(({ id }) => id === newDraft.id)?.status, "confirmed");
	assert.equal(confirmed.drafts.find(({ id }) => id === firstDraft.id)?.status, "superseded");
	const event = await events.next("persona");
	assert.equal(event.initialized, true);
	assert.equal(event.version, 1);
	events.close();

	// Confirming a superseded draft or an already-initialized account conflicts.
	assert.equal(
		(await json<{ kind: string }>(`/api/persona/drafts/${firstDraft.id}/confirm`, { method: "POST" }, 409)).kind,
		"locked",
	);

	// Once initialized the tool is no longer declared, and executing it cannot change anything.
	calls.length = 0;
	await send("以后请叫我老板");
	const lockedCall = calls.find(({ text }) => text.includes("以后请叫我老板"));
	assert.ok(lockedCall);
	const declared = declaredTools(lockedCall.messages);
	assert.equal(declared.includes("submit_persona_draft"), false);
	const lockedResults = calls
		.flatMap(({ messages }) => messages.filter((message) => message.role === "toolResult"))
		.map((message) => message.content.map((part) => (part.type === "text" ? part.text : "")).join(""));
	assert.ok(lockedResults.some((text) => text.includes("锁定")));
	const afterLocked = await persona();
	assert.equal(afterLocked.version, 1);
	assert.equal(afterLocked.assistantName, "小助二号");

	// The guide remains the only assistant-initiated turn and never produced a notification.
	const final = await main();
	assert.equal(final.requests.filter(({ displayKind }) => displayKind === "persona_onboarding").length, 1);
	assert.equal((await json<{ unreadTotal: number }>("/api/notifications")).unreadTotal, 0);
});

test("keeping the default closes onboarding with empty fields and no persona section", async (t) => {
	const { json, persona, send } = await start(t, (text, results) => {
		if (text.includes("保持默认")) {
			if (results.length === 0) return draftCall({ keepDefault: true });
			return fauxAssistantMessage("好的，保持默认。");
		}
		return fauxAssistantMessage("已收到");
	});

	const guide = (await json<Snapshot>("/api/main")).requests[0];
	assert.equal(guide.displayKind, "persona_onboarding");
	const { requestId } = await send("先不设置，保持默认就行");
	const draft = (await persona()).drafts[0];
	assert.equal(draft.keepDefault, true);
	assert.equal(draft.requestId, requestId);
	assert.deepEqual(draft.fields, {
		userAddress: "",
		assistantName: "",
		stylePresets: [],
		styleNotes: "",
		basePersona: "",
	});
	assert.equal(draft.keepDefault, true);
	assert.equal(draft.status, "pending");
	assert.equal(draft.reason, null);
	const confirmed = await json<PersonaSnapshot>(`/api/persona/drafts/${draft.id}/confirm`, { method: "POST" });
	assert.equal(confirmed.initialized, true);
	assert.equal(confirmed.version, 1);
	assert.equal(confirmed.assistantName, "");
	assert.equal(confirmed.basePersona, "");
});

test("manual save supersedes pending drafts, and cancellation keeps the account uninitialized", async (t) => {
	const { json, persona, send } = await start(t, (text, results) => {
		if (text.includes("起草")) {
			if (results.length === 0) return draftCall({ assistantName: "小助" });
			return fauxAssistantMessage("草案已提交。");
		}
		if (text.includes("超长")) {
			if (results.length === 0) return draftCall({ basePersona: "设".repeat(801) });
			return fauxAssistantMessage("字段超长。");
		}
		return fauxAssistantMessage("已收到");
	});

	await json<Snapshot>("/api/main");
	await send("超长设定试试");
	assert.deepEqual((await persona()).drafts, []);

	await send("帮我起草一个设定");
	const draft = (await persona()).drafts[0];
	assert.equal(draft.status, "pending");

	const cancelled = await json<PersonaSnapshot>(`/api/persona/drafts/${draft.id}/cancel`, { method: "POST" });
	assert.equal(cancelled.initialized, false);
	assert.equal(cancelled.drafts.find(({ id }) => id === draft.id)?.status, "cancelled");

	const second = await send("再起草一个设定");
	const pending = (await persona()).drafts.find(({ status }) => status === "pending");
	assert.ok(pending);
	assert.equal(pending.requestId, second.requestId);

	const saved = await json<PersonaSnapshot>("/api/persona", {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ assistantName: "Clio二号", version: 0 }),
	});
	assert.equal(saved.initialized, true);
	assert.equal(saved.version, 1);
	assert.equal(saved.drafts.find(({ id }) => id === pending.id)?.status, "superseded");
	assert.equal(saved.drafts.find(({ id }) => id === pending.id)?.reason, "manual_save");
	assert.equal(
		(await json<{ kind: string }>(`/api/persona/drafts/${pending.id}/confirm`, { method: "POST" }, 409)).kind,
		"locked",
	);
	assert.equal(
		(await json<{ kind: string }>(`/api/persona/drafts/${pending.id}/cancel`, { method: "POST" }, 409)).kind,
		"locked",
	);
});

test("restarting the account does not repeat onboarding", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "assistant-persona-restart-"));
	const plan: PlanHandler = () => fauxAssistantMessage("已收到");
	const boot = async () => {
		const directory = await ThreadDirectory.open({
			dataDir: root,
			onFatal: (error) => assert.fail(String(error)),
			proactive: { disableAutoStart: true },
			openSession: createOpenSession(root, plan),
		});
		const server = await listenMainThread(directory, 0);
		const close = async () => {
			await new Promise<void>((done) => {
				server.close(() => done());
				server.closeAllConnections();
			});
			await directory.close();
		};
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const snapshot = async () => {
			const response = await fetch(`${url}/api/main`);
			assert.equal(response.status, 200);
			return (await response.json()) as Snapshot;
		};
		return { snapshot, close };
	};
	const first = await boot();
	await first.snapshot();
	const stored = JSON.parse(await readFile(join(root, "persona.json"), "utf8")) as { onboardingPromptedAt: number };
	assert.equal(typeof stored.onboardingPromptedAt, "number");
	await first.close();
	const second = await boot();
	t.after(async () => {
		await second.close();
		await rm(root, { recursive: true, force: true });
	});
	const after = await second.snapshot();
	assert.equal(after.requests.filter(({ displayKind }) => displayKind === "persona_onboarding").length, 1);
});

function declaredTools(messages: readonly Message[]): string[] {
	return messages.flatMap((message) =>
		message.role === "system" ? (message.toolsAdded ?? []).map(({ name }) => name) : [],
	);
}

async function openEvents(url: string, path: string) {
	const response = await fetch(`${url}${path}`);
	assert.equal(response.status, 200);
	assert(response.body);
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	return {
		async next(event: string) {
			const pattern = new RegExp(`event: ${event}\\ndata: ([^\\n]+)\\n\\n`);
			const deadline = Date.now() + 10_000;
			for (;;) {
				const match = pattern.exec(buffer);
				if (match) {
					buffer = buffer.slice(match.index + match[0].length);
					return JSON.parse(match[1]) as { initialized?: boolean; version?: number };
				}
				assert(Date.now() < deadline, `timed out waiting for ${event} event`);
				const { value, done } = await reader.read();
				assert.equal(done, false, `stream closed before ${event} event`);
				buffer += decoder.decode(value, { stream: true });
			}
		},
		close() {
			void reader.cancel();
		},
	};
}

async function wait<T>(read: () => T | Promise<T>, label: string): Promise<NonNullable<T>> {
	const deadline = Date.now() + 10_000;
	for (;;) {
		const value = await read();
		if (value != null) return value;
		assert(Date.now() < deadline, `timed out waiting for ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}
