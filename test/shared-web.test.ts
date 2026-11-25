// Exercises the public entrance with two independent assistant backends and real browser cookies.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { listenMainThread } from "../src/main-thread/http.ts";
import { sectionedMemory } from "../src/main-thread/memory-markdown.ts";
import { openPiSession } from "../src/main-thread/pi-session.ts";
import { listenSharedWeb } from "../src/main-thread/shared-web.ts";
import { SharedWebAuthStore } from "../src/main-thread/shared-web-auth-store.ts";
import { ThreadDirectory } from "../src/main-thread/thread-directory.ts";
import { WebAuthStore } from "../src/main-thread/web-auth-store.ts";
import { Browser, CHROMIUM } from "./browser-support.ts";

const origin = "https://assistant.example.test";
const original = "original account test password";
const secondary = "secondary account test password";

test("the shared entrance isolates data and rejects a stale page with the current browser cookie", async (t) => {
	const app = await start(t);
	assert.equal((await app.request("/")).headers.get("location"), "/login");
	assert.equal((await app.request("/api/main")).status, 401);
	assert.equal((await app.login("lxy", original)).status, 401);
	const alice = await app.session("assistant", original);
	const bob = await app.session("lxy", secondary);
	assert.notEqual(alice.prefix, bob.prefix);
	assert.equal((await app.request("/api/main", { headers: { cookie: alice.cookie } })).status, 401);
	const created = await alice.request("/api/threads", json({ title: "Alice private thread" }));
	assert.equal(created.status, 201);
	const { id } = (await created.json()) as { id: string };
	assert.equal((await bob.request(`/api/threads/${id}`)).status, 404);
	const bobThread = await bob.request("/api/threads", json({ title: "Bob private thread" }));
	assert.equal(bobThread.status, 201);
	const bobId = ((await bobThread.json()) as { id: string }).id;
	assert.equal((await alice.request(`/api/threads/${bobId}`)).status, 404);
	assert.doesNotMatch(await (await bob.request("/api/threads")).text(), /Alice private thread/);
	assert.doesNotMatch(await (await alice.request("/api/threads")).text(), /Bob private thread/);
	assert.equal((await alice.request("/api/goals", json({ title: "Alice private goal" }))).status, 200);
	assert.doesNotMatch(await (await bob.request("/api/goals")).text(), /Alice private goal/);
	const originalMemory = (await (await alice.request("/api/memory")).json()) as { version: string };
	assert.equal(
		(
			await alice.request(
				"/api/memory",
				json({ version: originalMemory.version, markdown: sectionedMemory("- Alice private memory", "") }),
			)
		).status,
		200,
	);
	assert.doesNotMatch(await (await bob.request("/api/memory")).text(), /Alice private memory/);
	const file = "/api/main/attachments/private-file";
	assert.equal(
		(
			await alice.request(file, {
				method: "PUT",
				headers: {
					origin,
					"content-type": "application/octet-stream",
					"x-upload-request": "draft",
					"x-filename": "private.md",
				},
				body: "Alice private attachment",
			})
		).status,
		201,
	);
	assert.equal((await bob.request(file)).status, 404);
	assert.equal(
		(await bob.request(file, { method: "DELETE", headers: { origin, "x-upload-request": "draft" } })).status,
		200,
	);
	const digest = createAttachmentDigest("private-file");
	assert.equal(
		(
			await alice.request(
				"/api/main/messages",
				json({ requestId: "draft", text: "Alice private message", attachmentDigest: digest }),
			)
		).status,
		202,
	);
	assert.equal(await (await alice.request(file)).text(), "Alice private attachment");
	assert.doesNotMatch(await (await bob.request("/api/main")).text(), /Alice private message/);
	const stream = await alice.request("/api/threads/events");
	assert.equal(stream.status, 200);
	assert(stream.body);
	const reader = stream.body.getReader();
	assert.match(new TextDecoder().decode((await reader.read()).value), /Alice private thread/);
	const switched = await app.session("lxy", secondary, alice.cookie);
	await assert.rejects(reader.read());
	assert.equal((await alice.request("/auth/session")).status, 401);
	const stale = await app.request(`${alice.prefix}/api/threads`, {
		...json({ title: "Wrong account write" }),
		headers: { ...json({}).headers, cookie: switched.cookie, "x-assistant-user": "assistant" },
	});
	assert.equal(stale.status, 401);
	assert.doesNotMatch(await (await switched.request("/api/threads")).text(), /Wrong account write/);
	assert.equal(
		(await app.request(`${alice.prefix}/logout`, { method: "POST", headers: { origin, cookie: switched.cookie } }))
			.status,
		401,
	);
	assert.equal((await switched.request("/auth/session")).status, 204);
});

test("password changes and disabling are scoped to the selected account", async (t) => {
	const app = await start(t);
	const alice = await app.session("assistant", original);
	const bob = await app.session("lxy", secondary);
	const created = await bob.request("/api/threads", json({ title: "Preserved after disable" }));
	assert.equal(created.status, 201);
	await app.admin.setPassword("lxy", `${secondary} updated`);
	assert.equal((await bob.request("/auth/session")).status, 401);
	assert.equal((await alice.request("/auth/session")).status, 204);
	const updated = await app.session("lxy", `${secondary} updated`);
	const stream = await updated.request("/api/main/events");
	assert(stream.body);
	const reader = stream.body.getReader();
	assert.equal((await reader.read()).done, false);
	app.admin.setAccess("lxy", "disable");
	await assert.rejects(reader.read());
	assert.equal((await app.login("lxy", `${secondary} updated`)).status, 401);
	assert.equal((await alice.request("/api/main")).status, 200);
	app.admin.setAccess("lxy", "enable");
	assert.equal((await updated.request("/auth/session")).status, 401);
	const enabled = await app.session("lxy", `${secondary} updated`);
	assert.match(await (await enabled.request("/api/threads")).text(), /Preserved after disable/);
});

test(
	"switching browser tabs removes the old page and never carries its draft into the new account",
	{ skip: !CHROMIUM },
	async (t) => {
		const app = await start(t, "browser");
		const browser = await Browser.start();
		t.after(() => browser.close());
		await browser.open(app.url);
		await browser.waitFor("location.pathname === '/login'", 5000, "the login form");
		await browser.evaluate(`document.querySelector('#username').value = 'assistant';
		document.querySelector('#password').value = ${JSON.stringify(original)};
		document.querySelector('form').requestSubmit();`);
		await browser.waitFor(
			"document.querySelector('#connection')?.dataset.state === 'online'",
			5000,
			"the original chat",
		);
		await browser.call("Runtime.evaluate", {
			expression: `window.oldScope = webSessionPath('/api/threads');
				document.querySelector('#message').value = 'private draft';
				window.otherTab = window.open('/goals', 'assistant-account-switch');`,
			userGesture: true,
		});
		await browser.waitFor(
			"window.otherTab?.document.querySelector('meta[name=assistant-session]')",
			5000,
			"the second tab",
		);
		const status = await browser.evaluate<number>(`(async () => {
		const response = await window.otherTab.fetch('/login', { method: 'POST', redirect: 'manual',
			body: new URLSearchParams({username: 'lxy', password: ${JSON.stringify(secondary)}}) });
		const stale = await fetch(window.oldScope, { method: 'POST', headers: {'Content-Type': 'application/json'},
			body: JSON.stringify({title: 'old tab write'}) });
		window.otherTab.location.replace('/');
		return response.type === 'opaqueredirect' ? stale.status : 0;
	})()`);
		assert.equal(status, 401);
		await browser.waitFor(
			"document.querySelector('#connection')?.dataset.state === 'online' && !document.querySelector('#message').value",
			10000,
			"the new account with an empty draft",
		);
		assert.equal(await browser.evaluate("document.body.textContent.includes('old tab write')"), false);
	},
);

function json(data: object) {
	return { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(data) };
}

async function start(t: TestContext, mode?: "browser") {
	const root = await mkdtemp(join(tmpdir(), "p2acct-"));
	const legacy = new WebAuthStore(join(root, "legacy.db"));
	await legacy.setPassword(original);
	const previousDigest = createHash("sha256").update("a".repeat(43)).digest("hex");
	assert.equal(
		await legacy.issue({ username: "assistant", password: original }, previousDigest, () => Date.now() + 60000),
		true,
	);
	legacy.close();
	const authPath = join(root, "shared.db");
	const admin = new SharedWebAuthStore(authPath);
	admin.importAssistant(join(root, "legacy.db"));
	await admin.setPassword("lxy", secondary);
	const store = new SharedWebAuthStore(authPath);
	const backends = new Map<string, string>();
	const servers: Server[] = [];
	const directories: ThreadDirectory[] = [];
	t.after(async () => {
		for (const server of servers) {
			await new Promise<void>((done) => {
				server.close(() => done());
				server.closeAllConnections();
			});
		}
		for (const directory of directories) await directory.close();
		store.close();
		admin.close();
		await rm(root, { recursive: true, force: true });
	});
	for (const username of ["assistant", "lxy"]) {
		const dataDir = join(root, username);
		const directory = await ThreadDirectory.open({
			dataDir,
			onFatal: (error) => assert.fail(String(error)),
			async openSession(manager) {
				const faux = fauxProvider();
				const runtime = await ModelRuntime.create({
					credentials: new InMemoryCredentialStore(),
					modelsPath: null,
					modelsStorePath: join(dataDir, "models.json"),
					refreshOnCreate: false,
				});
				runtime.registerNativeProvider(faux.provider);
				return openPiSession(manager, { model: faux.getModel(), modelRuntime: runtime });
			},
		});
		directories.push(directory);
		const socketPath = join(root, `${username}.sock`);
		servers.push(await listenMainThread(directory, socketPath));
		backends.set(username, socketPath);
	}
	const port = mode ? await reserveLoopbackPort() : 0;
	const entrance = await listenSharedWeb(store, mode ? `http://127.0.0.1:${port}` : origin, backends, port);
	servers.unshift(entrance);
	const url = `http://127.0.0.1:${(entrance.address() as AddressInfo).port}`;
	const request = (path: string, options: RequestInit = {}) =>
		fetch(`${url}${path}`, { redirect: "manual", signal: AbortSignal.timeout(10000), ...options });
	const login = (username: string, password: string, cookie?: string) =>
		request("/login", {
			method: "POST",
			headers: { origin, ...(cookie ? { cookie } : {}) },
			body: new URLSearchParams({ username, password }),
		});
	assert.equal(
		(await request("/", { headers: { cookie: `__Host-assistant-session=${"a".repeat(43)}` } })).status,
		303,
	);
	return {
		url,
		admin,
		request,
		login,
		async session(username: string, password: string, previous?: string) {
			const response = await login(username, password, previous);
			assert.equal(response.status, 303);
			const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
			assert(cookie);
			const page = await request("/", { headers: { cookie } });
			const secret = /name="assistant-session" content="([a-f0-9]{64})"/.exec(await page.text())?.[1];
			assert(secret);
			const prefix = `/_session/${secret}`;
			return {
				cookie,
				prefix,
				request: (path: string, options: RequestInit = {}) => {
					const headers = new Headers(options.headers);
					headers.set("cookie", cookie);
					return request(`${prefix}${path}`, { ...options, headers });
				},
			};
		},
	};
}

function createAttachmentDigest(id: string): string {
	return createHash("sha256").update(`${id}\n`).digest("hex");
}

async function reserveLoopbackPort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}
