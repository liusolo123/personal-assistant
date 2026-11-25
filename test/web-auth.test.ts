// Verifies form login and session revocation through the real HTTP and SSE routes.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { listenMainThread } from "../src/main-thread/http.ts";
import { openPiSession } from "../src/main-thread/pi-session.ts";
import { ThreadDirectory } from "../src/main-thread/thread-directory.ts";
import { WebAuth } from "../src/main-thread/web-auth.ts";
import { WebAuthStore } from "../src/main-thread/web-auth-store.ts";
import { Browser, CHROMIUM } from "./browser-support.ts";

const origin = "https://assistant.example.test";
const password = "test password for the assistant";
const hour = 60 * 60 * 1000;
const month = 30 * 24 * hour;

test("only the login surface is public; browsers are redirected and APIs reject unauthorized requests", async (t) => {
	const app = await start(t);
	for (const [path, location] of [
		["/", "/login"],
		["/goals", "/login?next=%2Fgoals"],
		["/memory", "/login?next=%2Fmemory"],
	]) {
		const response = await app.request(path);
		assert.equal(response.status, 303);
		assert.equal(response.headers.get("location"), location);
	}
	for (const path of [
		"/api/main",
		"/api/threads",
		"/api/main/events",
		"/api/threads/events",
		"/api/goals",
		"/api/memory",
		"/api/main/attachments/example",
	]) {
		assert.equal((await app.request(path)).status, 401, path);
	}
	assert.equal((await app.request("/api/main/attachments/example", { method: "PUT" })).status, 401);
	assert.equal((await app.request("/api/main/attachments/example", { method: "DELETE" })).status, 401);
	assert.equal((await app.request("/login.css")).status, 200);
	assert.equal((await app.request("/main-chat.js")).status, 401);
	const page = await app.request("/login?next=//elsewhere.example");
	assert.equal(page.headers.get("cache-control"), "no-store");
	assert.match(await page.text(), /name="next" value="\/"/);
	assert.equal((await app.login({ origin: "https://elsewhere.example" })).status, 403);
	const accepted = await app.login({ next: "//elsewhere.example" });
	assert.equal(accepted.headers.get("location"), "/");
	const cookie = credential(accepted);
	assert.equal((await app.request("/api/threads", { headers: { cookie } })).status, 200);
	assert.equal(
		(
			await app.request("/api/threads", {
				method: "POST",
				headers: { cookie, origin: "https://sibling.example.test" },
			})
		).status,
		403,
	);
	assert.equal((await app.request("/logout", { method: "POST", headers: { cookie } })).status, 403);
	assert.equal((await app.request("/logout", { headers: { cookie } })).status, 404);
});

test("30 days and 12 hours are absolute server deadlines and survive a listener restart", async (t) => {
	const app = await start(t);
	const remembered = await app.login({ remember: true, next: "/goals" });
	const temporary = await app.login();
	assert.equal(remembered.headers.get("location"), "/goals");
	assert.match(remembered.headers.get("set-cookie") ?? "", /; Max-Age=2592000$/);
	assert.doesNotMatch(temporary.headers.get("set-cookie") ?? "", /(?:Max-Age|Expires)=/i);
	const cookie = credential(remembered);
	const temporaryCookie = credential(temporary);
	assert.match(
		remembered.headers.get("set-cookie") ?? "",
		/^__Host-assistant-session=[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=Lax;/,
	);
	await app.restart();
	app.advance(12 * hour - 1);
	assert.equal((await app.request("/auth/session", { headers: { cookie: temporaryCookie } })).status, 204);
	app.advance(1);
	assert.equal((await app.request("/auth/session", { headers: { cookie: temporaryCookie } })).status, 401);
	app.advance(month - 12 * hour - 1);
	const last = await app.request("/auth/session", { headers: { cookie } });
	assert.equal(last.status, 204);
	assert.equal(last.headers.has("set-cookie"), false);
	app.advance(1);
	assert.equal((await app.request("/auth/session", { headers: { cookie } })).status, 401);
});

test("logout disconnects active streams and only revokes this browser; rotation revokes the rest", async (t) => {
	const app = await start(t);
	const cookie = credential(await app.login({ remember: true }));
	const other = credential(await app.login({ remember: true }));
	const streams = await Promise.all(
		["/api/main/events", "/api/threads/events"].map(async (path) => {
			const response = await app.request(path, { headers: { cookie } });
			assert.equal(response.status, 200);
			assert(response.body);
			const reader = response.body.getReader();
			assert.match(new TextDecoder().decode((await reader.read()).value), /^event: (snapshot|directory)/);
			return reader;
		}),
	);
	const logout = await app.request("/logout", { method: "POST", headers: { cookie, origin } });
	assert.equal(logout.headers.get("location"), "/login");
	assert.match(logout.headers.get("set-cookie") ?? "", /; Max-Age=0$/);
	for (const stream of streams) assert.equal((await stream.read()).done, true);
	assert.equal((await app.request("/api/main", { headers: { cookie } })).status, 401);
	assert.equal((await app.request("/api/main", { headers: { cookie: other } })).status, 200);
	await app.rotate();
	assert.equal((await app.request("/api/main", { headers: { cookie: other } })).status, 401);
	assert.equal((await app.login()).status, 401);
	assert.equal((await app.login({ password: `${password} new` })).status, 303);
});

test("an open stream ends when its login expires", async (t) => {
	const app = await start(t);
	const cookie = credential(await app.login({ remember: true }));
	app.advance(month - 1000);
	const response = await app.request("/api/main/events", { headers: { cookie } });
	assert.equal(response.status, 200);
	assert(response.body);
	const reader = response.body.getReader();
	assert.match(new TextDecoder().decode((await reader.read()).value), /^event: snapshot/);
	app.advance(1000);
	assert.equal((await reader.read()).done, true);
});

test("login failures are generic and throttled before repeated password hashing", async (t) => {
	const app = await start(t);
	for (let index = 0; index < 8; index++) {
		const response = await app.login({ password: "wrong" });
		assert.equal(response.status, 401);
		assert.match(await response.text(), /账号或密码不正确/);
		assert.equal(response.headers.has("set-cookie"), false);
	}
	const limited = await app.login();
	assert.equal(limited.status, 429);
	assert.equal(limited.headers.get("retry-after"), "300");
	app.advance(5 * 60_000);
	assert.equal((await app.login()).status, 303);
});

test("a frontend requiring form auth fails closed if the server is not configured", async (t) => {
	const app = await start(t);
	await app.restart("without-auth");
	assert.equal((await app.request("/api/main", { headers: { "x-assistant-form-auth": "required" } })).status, 503);
	assert.equal((await app.request("/api/main")).status, 200);
});

test("the actual login form remembers a browser and signs out on a narrow viewport", { skip: !CHROMIUM }, async (t) => {
	const app = await start(t, "loopback-origin");
	const browser = await Browser.start();
	t.after(() => browser.close());
	await browser.setViewport(390, 844);
	await browser.call("Page.addScriptToEvaluateOnNewDocument", { source: "delete AbortSignal.timeout;" });
	await browser.open(app.url());
	assert.equal(await browser.evaluate("location.pathname"), "/login");
	assert.equal(await browser.evaluate('document.querySelector("[name=remember]").checked'), false);
	assert.equal(await browser.evaluate("document.documentElement.scrollWidth === innerWidth"), true);
	await browser.evaluate('document.querySelector("#username").focus()');
	await browser.insertText("assistant");
	await browser.press("Tab");
	await browser.insertText(password);
	await browser.evaluate('document.querySelector("[name=remember]").click()');
	await browser.evaluate('document.querySelector("form").requestSubmit()');
	await browser.waitFor(
		"location.pathname === '/' && document.querySelector('#connection').dataset.state === 'online'",
		5000,
		"signed-in chat",
	);
	await browser.evaluate('document.querySelector("#thread-menu").click()');
	await browser.waitFor("!document.querySelector('#web-logout').hidden", 5000, "logout button");
	assert.equal(await browser.evaluate("document.cookie.includes('assistant-session')"), false);
	await browser.evaluate('document.querySelector("#web-logout button").click()');
	await browser.waitFor("location.pathname === '/login'", 5000, "login page after logout");
});

function credential(response: Response): string {
	assert.equal(response.status, 303);
	const cookie = response.headers.get("set-cookie");
	assert(cookie);
	return cookie.split(";", 1)[0];
}

async function start(t: TestContext, mode?: "loopback-origin") {
	const dataDir = await mkdtemp(join(tmpdir(), "assistant-web-auth-"));
	t.after(() => rm(dataDir, { recursive: true, force: true }));
	const path = join(dataDir, "web-auth.db");
	let store = new WebAuthStore(path);
	await store.setPassword(password);
	let now = Date.now();
	const directory = await ThreadDirectory.open({
		dataDir,
		onFatal: (error) => assert.fail(String(error)),
		async openSession(manager) {
			const faux = fauxProvider();
			const runtime = await ModelRuntime.create({
				credentials: new InMemoryCredentialStore(),
				modelsPath: null,
				modelsStorePath: join(dataDir, "model-cache.json"),
				refreshOnCreate: false,
			});
			runtime.registerNativeProvider(faux.provider);
			return openPiSession(manager, { model: faux.getModel(), modelRuntime: runtime });
		},
	});
	const listen = async (authOrigin = origin, port = 0, authEnabled = true) => {
		const server = await listenMainThread(
			directory,
			port,
			authEnabled ? new WebAuth(store, authOrigin, () => now) : undefined,
		);
		const boundPort = (server.address() as AddressInfo).port;
		return { server, port: boundPort, url: `http://127.0.0.1:${boundPort}` };
	};
	let running = await listen();
	const stop = async () => {
		const { server } = running;
		const closed = new Promise<void>((resolve) => server.close(() => resolve()));
		server.closeAllConnections();
		await closed;
	};
	if (mode === "loopback-origin") {
		await stop();
		running = await listen(running.url, running.port);
	}
	t.after(async () => {
		await stop();
		store.close();
		await directory.close();
	});
	const request = (path: string, options: RequestInit = {}) =>
		fetch(`${running.url}${path}`, { redirect: "manual", signal: AbortSignal.timeout(5000), ...options });
	return {
		request,
		url: () => running.url,
		advance: (ms: number) => {
			now += ms;
		},
		async restart(mode?: "without-auth") {
			await stop();
			store.close();
			store = new WebAuthStore(path);
			running = await listen(origin, 0, mode !== "without-auth");
		},
		async rotate() {
			const writer = new WebAuthStore(path);
			try {
				await writer.setPassword(`${password} new`);
			} finally {
				writer.close();
			}
		},
		login(options: { password?: string; remember?: boolean; next?: string; origin?: string } = {}) {
			const form = new URLSearchParams({ username: "assistant", password: options.password ?? password });
			if (options.remember) form.set("remember", "yes");
			if (options.next) form.set("next", options.next);
			return request("/login", { method: "POST", headers: { origin: options.origin ?? origin }, body: form });
		},
	};
}
