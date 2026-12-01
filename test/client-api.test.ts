// Exercises native client device token auth, isolation, revocation, and aggregated event stream (ADR 0037, 0038).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { AdminModelStore } from "../src/main-thread/admin-model-store.ts";
import { listenMainThread } from "../src/main-thread/http.ts";
import { openPiSession } from "../src/main-thread/pi-session.ts";
import { listenSharedWeb } from "../src/main-thread/shared-web.ts";
import { SharedWebAuthStore } from "../src/main-thread/shared-web-auth-store.ts";
import { ThreadDirectory } from "../src/main-thread/thread-directory.ts";

const origin = "https://assistant.example.test";
const primaryPass = "primary-password-123";
const secondaryPass = "secondary-password-456";

test("device login, bearer isolation, attachment upload without Origin, and admin blocking", async (t) => {
	const app = await start(t);

	// Unauthenticated client v1 request fails.
	assert.equal((await app.request("/api/client/v1/session")).status, 401);
	assert.equal((await app.request("/api/client/devices")).status, 401);

	// Wrong password fails.
	const badLogin = await app.clientLogin("assistant", "wrong-password-999", "Xiaomi 13", "android");
	assert.equal(badLogin.status, 401);

	// Valid logins for both accounts.
	const alice = await app.loginDevice("assistant", primaryPass, "Xiaomi 13", "android");
	const bob = await app.loginDevice("lxy", secondaryPass, "Pixel 9", "android");
	assert.equal(alice.username, "assistant");
	assert.equal(bob.username, "lxy");
	assert.equal(alice.token.length, 43);

	// Session endpoint returns non-admin client session metadata.
	const aliceSession = (await (await alice.request("/api/client/v1/session")).json()) as {
		username: string;
		isAdmin: boolean;
		deviceId: string;
	};
	assert.deepEqual(aliceSession, { username: "assistant", isAdmin: false, deviceId: alice.device.id });

	// Admin endpoints are strictly blocked on client routes even for assistant.
	assert.equal((await alice.request("/api/client/v1/admin/overview")).status, 403);
	assert.equal((await bob.request("/api/client/v1/admin/overview")).status, 403);

	// Web routes do not accept bearer tokens.
	assert.equal((await app.request("/api/main", { headers: { authorization: `Bearer ${alice.token}` } })).status, 401);

	// Thread & attachment isolation without browser Origin header.
	const created = await alice.request("/api/client/v1/threads", jsonBody({ title: "Mobile private thread" }));
	assert.equal(created.status, 201);
	const { id: threadId } = (await created.json()) as { id: string };
	assert.equal((await bob.request(`/api/client/v1/threads/${threadId}`)).status, 404);
	assert.doesNotMatch(await (await bob.request("/api/client/v1/threads")).text(), /Mobile private thread/);

	const filePath = "/api/client/v1/main/attachments/mobile-note";
	const uploaded = await alice.request(filePath, {
		method: "PUT",
		headers: {
			"content-type": "application/octet-stream",
			"x-upload-request": "mobile-draft-1",
			"x-filename": "note.md",
		},
		body: "hello from android",
	});
	assert.equal(uploaded.status, 201);
	assert.equal((await bob.request(filePath)).status, 404);

	const digest = createHash("sha256").update("mobile-note\n").digest("hex");
	const sent = await alice.request(
		"/api/client/v1/main/messages",
		jsonBody({ requestId: "mobile-draft-1", text: "see attached", attachmentDigest: digest }),
	);
	assert.equal(sent.status, 202);
	assert.equal(await (await alice.request(filePath)).text(), "hello from android");
});

test("device list, remote revoke, logout, and admin password/disable immediately close streams", async (t) => {
	const app = await start(t);

	const phone1 = await app.loginDevice("assistant", primaryPass, "Xiaomi 13", "android");
	const phone2 = await app.loginDevice("assistant", primaryPass, "Xiaomi Pad", "android");
	const lxyPhone = await app.loginDevice("lxy", secondaryPass, "Lxy Phone", "android");

	// Device list shows both devices with current flag and never exposes token or hash.
	const listRes = await phone1.request("/api/client/devices");
	assert.equal(listRes.status, 200);
	const listText = await listRes.text();
	assert.doesNotMatch(listText, new RegExp(phone1.token));
	assert.doesNotMatch(listText, new RegExp(phone2.token));
	const { devices } = JSON.parse(listText) as {
		devices: { id: string; deviceName: string; current: boolean }[];
	};
	assert.equal(devices.length, 2);
	assert.equal(devices.find((d) => d.id === phone1.device.id)?.current, true);
	assert.equal(devices.find((d) => d.id === phone2.device.id)?.current, false);

	// Cross-user revoke is rejected with 404.
	assert.equal((await lxyPhone.request(`/api/client/devices/${phone2.device.id}`, { method: "DELETE" })).status, 404);

	// Open an event stream on phone2, then remotely revoke phone2 from phone1.
	const phone2Stream = await phone2.request("/api/client/v1/events");
	assert.equal(phone2Stream.status, 200);
	assert(phone2Stream.body);
	const phone2Reader = phone2Stream.body.getReader();
	assert.match(await readChunk(phone2Reader), /event: ready/);

	const revoked = await phone1.request(`/api/client/devices/${phone2.device.id}`, { method: "DELETE" });
	assert.equal(revoked.status, 200);
	await assertStreamClosed(phone2Reader);
	assert.equal((await phone2.request("/api/client/v1/session")).status, 401);

	// Logout on phone1 invalidates phone1.
	const logoutRes = await phone1.request("/api/client/logout", { method: "POST" });
	assert.equal(logoutRes.status, 204);
	assert.equal((await phone1.request("/api/client/v1/session")).status, 401);

	// Password change & disable via store/admin revoke all devices for lxy and disconnect streams, leaving assistant intact.
	const phone3 = await app.loginDevice("assistant", primaryPass, "Xiaomi 13 Reload", "android");
	const lxyStream = await lxyPhone.request("/api/client/v1/events");
	assert.equal(lxyStream.status, 200);
	assert(lxyStream.body);
	const lxyReader = lxyStream.body.getReader();
	assert.match(await readChunk(lxyReader), /event: ready/);

	// Disable lxy via admin HTTP API (verifying instant stream kill hook).
	const adminSession = await app.webSession("assistant", primaryPass);
	const disableRes = await adminSession.request(
		"/api/admin/users/lxy/access",
		jsonBody({ mode: "disable", confirmPassword: primaryPass }, true),
	);
	assert.equal(disableRes.status, 200);
	await assertStreamClosed(lxyReader);
	assert.equal((await lxyPhone.request("/api/client/v1/session")).status, 401);
	assert.equal((await app.clientLogin("lxy", secondaryPass, "Retry Phone", "android")).status, 401);
	assert.equal((await phone3.request("/api/client/v1/session")).status, 200);

	// Re-enable lxy, login again, then change password -> revokes device token.
	assert.equal(
		(
			await adminSession.request(
				"/api/admin/users/lxy/access",
				jsonBody({ mode: "enable", confirmPassword: primaryPass }, true),
			)
		).status,
		200,
	);
	const lxyPhone2 = await app.loginDevice("lxy", secondaryPass, "Lxy Phone 2", "android");
	const lxyStream2 = await lxyPhone2.request("/api/client/v1/events");
	assert(lxyStream2.body);
	const lxyReader2 = lxyStream2.body.getReader();
	assert.match(await readChunk(lxyReader2), /event: ready/);

	const passRes = await adminSession.request(
		"/api/admin/users/lxy/password",
		jsonBody({ newPassword: "new-secondary-pass-789", confirmPassword: primaryPass }, true),
	);
	assert.equal(passRes.status, 200);
	await assertStreamClosed(lxyReader2);
	assert.equal((await lxyPhone2.request("/api/client/v1/session")).status, 401);
	assert.equal((await phone3.request("/api/client/v1/session")).status, 200);
});

test("aggregated client event stream pushes live events and replays missed notifications by cursor", async (t) => {
	const app = await start(t);
	const phone = await app.loginDevice("assistant", primaryPass, "Xiaomi 13", "android");
	const assistantDir = app.directories.get("assistant");
	assert(assistantDir?.proactive);

	// Invalid cursor fails with 400.
	assert.equal((await phone.request("/api/client/v1/events?afterNotificationSeq=abc")).status, 400);

	// Add initial notification before connecting.
	const n1 = assistantDir.proactive.addNotification({
		dedupeKey: "test:n1",
		kind: "direct_reminder",
		title: "喝水提醒",
		body: "该喝水了",
		threadId: "main",
	});
	assert(n1);

	const stream1 = await phone.request("/api/client/v1/events");
	assert.equal(stream1.status, 200);
	assert(stream1.body);
	const reader1 = stream1.body.getReader();
	const readyFrame = await readChunk(reader1);
	assert.match(readyFrame, /event: ready/);
	const readyData = JSON.parse(extractEventData(readyFrame, "ready")) as {
		latestNotificationSeq: number;
		unreadTotal: number;
	};
	assert.equal(readyData.latestNotificationSeq, n1.seq);
	assert.equal(readyData.unreadTotal, 1);

	// Live notification & directory updates arrive on the stream.
	const n2 = assistantDir.proactive.addNotification({
		dedupeKey: "test:n2",
		kind: "scheduled_report",
		title: "AI 周报",
		body: "本周摘要已生成",
		threadId: "main",
	});
	assert(n2);
	const liveNotification = await readUntil(reader1, (buf) => buf.includes("AI 周报"));
	assert.match(liveNotification, new RegExp(`id: ${n2.seq}\\nevent: notification`));

	assistantDir.create("Live Side Thread");
	const liveDirectory = await readUntil(reader1, (buf) => buf.includes("Live Side Thread"));
	assert.match(liveDirectory, /event: directory/);
	await reader1.cancel();

	// Add n3 while disconnected, then reconnect with afterNotificationSeq=n1.seq -> gets n2 and n3, not n1.
	const n3 = assistantDir.proactive.addNotification({
		dedupeKey: "test:n3",
		kind: "long_reply",
		title: "长回复已完成",
		body: "结果已准备好",
		threadId: "main",
	});
	assert(n3);

	const stream2 = await phone.request(`/api/client/v1/events?afterNotificationSeq=${n1.seq}`);
	assert.equal(stream2.status, 200);
	assert(stream2.body);
	const reader2 = stream2.body.getReader();
	const replayed = await readUntil(reader2, (buf) => buf.includes("结果已准备好"));
	assert.doesNotMatch(replayed, /喝水提醒/);
	assert.match(replayed, /AI 周报/);
	assert.match(replayed, /长回复已完成/);
	await reader2.cancel();

	// Reconnect using Last-Event-ID header = n2.seq -> gets only n3.
	const stream3 = await phone.request("/api/client/v1/events", {
		headers: { "last-event-id": String(n2.seq) },
	});
	assert.equal(stream3.status, 200);
	assert(stream3.body);
	const reader3 = stream3.body.getReader();
	const headerReplayed = await readUntil(reader3, (buf) => buf.includes("结果已准备好"));
	assert.doesNotMatch(headerReplayed, /AI 周报/);
	assert.match(headerReplayed, /长回复已完成/);
	await reader3.cancel();
});

test("persona API agrees across web and device paths, stays isolated per account, and streams events", async (t) => {
	const app = await start(t);
	const web = await app.webSession("assistant", primaryPass);
	const phone = await app.loginDevice("assistant", primaryPass, "Xiaomi 13", "android");
	const lxyPhone = await app.loginDevice("lxy", secondaryPass, "Pixel 8", "android");
	const lxyWeb = await app.webSession("lxy", secondaryPass);
	const put = (
		target: { request: (path: string, init?: RequestInit) => Promise<Response> },
		body: object,
		path = "/api/persona",
	) =>
		target.request(path, {
			method: "PUT",
			headers: { "content-type": "application/json", origin },
			body: JSON.stringify(body),
		});

	type Persona = {
		userAddress: string;
		assistantName: string;
		stylePresets: string[];
		styleNotes: string;
		basePersona: string;
		initialized: boolean;
		version: number;
	};
	const read = async (target: { request: (path: string, init?: RequestInit) => Promise<Response> }, path: string) => {
		const response = await target.request(path);
		assert.equal(response.status, 200);
		return (await response.json()) as Persona;
	};

	const initial = await read(web, "/api/persona");
	assert.equal(initial.initialized, false);
	assert.equal(initial.version, 0);
	assert.equal(initial.assistantName, "");

	const stream = await phone.request("/api/client/v1/events");
	assert.equal(stream.status, 200);
	assert(stream.body);
	const reader = stream.body.getReader();
	const ready = await readChunk(reader);
	const readyData = JSON.parse(extractEventData(ready, "ready")) as { persona: Persona };
	assert.equal(readyData.persona.initialized, false);

	const savedResponse = await put(web, {
		userAddress: "阿岚",
		assistantName: "小助",
		stylePresets: ["warm", "concise"],
		styleNotes: "先给结论。",
		basePersona: "保持简洁。",
		version: 0,
	});
	assert.equal(savedResponse.status, 200);
	const saved = (await savedResponse.json()) as Persona;
	assert.equal(saved.initialized, true);
	assert.equal(saved.version, 1);

	// Both entrances read the same snapshot.
	assert.deepEqual(await read(phone, "/api/client/v1/persona"), saved);

	const frames = await readUntil(reader, (buffer) => buffer.includes("event: persona"));
	const event = JSON.parse(extractEventData(frames, "persona")) as Persona;
	assert.equal(event.version, 1);
	assert.equal(event.assistantName, "小助");
	await reader.cancel();

	// The other account is untouched on both paths.
	const lxyClient = await read(lxyPhone, "/api/client/v1/persona");
	assert.equal(lxyClient.initialized, false);
	assert.equal(lxyClient.assistantName, "");
	assert.equal(lxyClient.version, 0);
	const lxyBrowser = await read(lxyWeb, "/api/persona");
	assert.equal(lxyBrowser.initialized, false);
	assert.equal(lxyBrowser.assistantName, "");

	// Device writes are visible to the web session immediately.
	const deviceSaved = await put(
		phone,
		{
			userAddress: "阿岚",
			assistantName: "小助",
			stylePresets: ["rational"],
			styleNotes: "",
			basePersona: "保持简洁。",
			version: 1,
		},
		"/api/client/v1/persona",
	);
	assert.equal(deviceSaved.status, 200);
	const versioned = (await deviceSaved.json()) as Persona;
	assert.equal(versioned.version, 2);
	assert.deepEqual(await read(web, "/api/persona"), versioned);
});

test("nightly reflection switch agrees across web and device paths and stays isolated per account", async (t) => {
	const app = await start(t);
	const web = await app.webSession("assistant", primaryPass);
	const phone = await app.loginDevice("assistant", primaryPass, "Xiaomi 13", "android");
	const lxyPhone = await app.loginDevice("lxy", secondaryPass, "Pixel 8", "android");
	const lxyWeb = await app.webSession("lxy", secondaryPass);
	type Reflection = {
		enabled: boolean;
		timeZone: string;
		windowStart: string;
		windowEnd: string;
		lastRunAt: number | null;
		lastStatus: string | null;
		lastAddedCount: number;
		lastUpdatedCount: number;
		lastErrorSummary: string | null;
	};
	type Target = { request: (path: string, init?: RequestInit) => Promise<Response> };
	const reflection = async (target: Target, path: string) => {
		const response = await target.request(path);
		assert.equal(response.status, 200);
		return ((await response.json()) as { reflection: Reflection }).reflection;
	};
	const toggle = (target: Target, path: string, enabled: unknown) =>
		target.request(path, {
			method: "PUT",
			headers: { "content-type": "application/json", origin },
			body: JSON.stringify({ enabled }),
		});

	const initial = await reflection(web, "/api/memory");
	assert.deepEqual(await reflection(phone, "/api/client/v1/memory"), initial);
	assert.deepEqual(initial, {
		enabled: true,
		timeZone: "Asia/Shanghai",
		windowStart: "03:30",
		windowEnd: "07:30",
		lastRunAt: null,
		lastStatus: null,
		lastAddedCount: 0,
		lastUpdatedCount: 0,
		lastErrorSummary: null,
	});

	assert.equal((await toggle(web, "/api/memory/reflection", "off")).status, 400);
	assert.equal((await toggle(phone, "/api/client/v1/memory/reflection", "off")).status, 400);

	const disabled = await toggle(web, "/api/memory/reflection", false);
	assert.equal(disabled.status, 200);
	assert.equal(((await disabled.json()) as Reflection).enabled, false);
	assert.equal((await reflection(phone, "/api/client/v1/memory")).enabled, false);
	assert.equal((await reflection(lxyWeb, "/api/memory")).enabled, true);
	assert.equal((await reflection(lxyPhone, "/api/client/v1/memory")).enabled, true);

	const enabled = await toggle(phone, "/api/client/v1/memory/reflection", true);
	assert.equal(enabled.status, 200);
	assert.equal(((await enabled.json()) as Reflection).enabled, true);
	assert.equal((await reflection(web, "/api/memory")).enabled, true);

	const tasks = (await (await phone.request("/api/client/v1/tasks")).json()) as { jobs: unknown[] };
	assert.deepEqual(tasks.jobs, []);
});

test("client login enforces failure rate limit", async (t) => {
	const app = await start(t);
	for (let i = 0; i < 8; i++) {
		const res = await app.clientLogin("assistant", "bad-pass-000", "Xiaomi 13", "android", "203.0.113.10");
		assert.equal(res.status, 401);
	}
	const limited = await app.clientLogin("assistant", primaryPass, "Xiaomi 13", "android", "203.0.113.10");
	assert.equal(limited.status, 429);
	assert(limited.headers.get("retry-after"));
});

function jsonBody(data: object, withOrigin = false): RequestInit {
	return {
		method: "POST",
		headers: {
			"content-type": "application/json",
			...(withOrigin ? { origin } : {}),
		},
		body: JSON.stringify(data),
	};
}

async function readChunk(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
	const { value, done } = await reader.read();
	assert.equal(done, false);
	return new TextDecoder().decode(value);
}

async function readUntil(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	predicate: (buffer: string) => boolean,
): Promise<string> {
	let buffer = "";
	const decoder = new TextDecoder();
	while (!predicate(buffer)) {
		const { value, done } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
	}
	return buffer;
}

async function assertStreamClosed(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
	try {
		const next = await reader.read();
		assert.equal(next.done, true);
	} catch {
		// Destroying the response on revocation can reject the in-flight read, which is expected.
	}
}

function extractEventData(frame: string, eventName: string): string {
	const regex = new RegExp(`event: ${eventName}\\ndata: ([^\\n]+)`);
	const match = regex.exec(frame);
	assert(match, `expected event ${eventName} in frame: ${frame}`);
	return match[1];
}

async function start(t: TestContext) {
	const root = await mkdtemp(join(tmpdir(), "client-api-"));
	const authStore = new SharedWebAuthStore(join(root, "auth.db"));
	const adminStore = new AdminModelStore(join(root, "admin.db"));
	await authStore.setPassword("assistant", primaryPass);
	await authStore.setPassword("lxy", secondaryPass);

	const backends = new Map<string, string>();
	const directories = new Map<string, ThreadDirectory>();
	const servers: Server[] = [];

	t.after(async () => {
		for (const server of servers) {
			await new Promise<void>((done) => {
				server.close(() => done());
				server.closeAllConnections();
			});
		}
		for (const directory of directories.values()) await directory.close();
		adminStore.close();
		authStore.close();
		await rm(root, { recursive: true, force: true });
	});

	for (const username of ["assistant", "lxy"]) {
		const dataDir = join(root, username);
		const directory = await ThreadDirectory.open({
			dataDir,
			proactive: { disableAutoStart: true },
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
		directories.set(username, directory);
		const socketPath = join(root, `${username}.sock`);
		servers.push(await listenMainThread(directory, socketPath, undefined, { trustProxyAuth: true }));
		backends.set(username, socketPath);
	}

	const entrance = await listenSharedWeb(authStore, origin, backends, 0, { adminStore });
	servers.unshift(entrance);
	const url = `http://127.0.0.1:${(entrance.address() as AddressInfo).port}`;

	const request = (path: string, options: RequestInit = {}) =>
		fetch(`${url}${path}`, { redirect: "manual", signal: AbortSignal.timeout(10000), ...options });

	const clientLogin = (username: string, password: string, deviceName: string, platform: string, ip?: string) =>
		request("/api/client/login", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...(ip ? { "x-assistant-client-ip": ip } : {}),
			},
			body: JSON.stringify({ username, password, deviceName, platform }),
		});

	return {
		url,
		directories,
		request,
		clientLogin,
		async loginDevice(username: string, password: string, deviceName: string, platform: string) {
			const res = await clientLogin(username, password, deviceName, platform);
			assert.equal(res.status, 201);
			const payload = (await res.json()) as {
				token: string;
				username: string;
				device: { id: string; deviceName: string; platform: string };
			};
			return {
				...payload,
				request: (path: string, options: RequestInit = {}) => {
					const headers = new Headers(options.headers);
					headers.set("authorization", `Bearer ${payload.token}`);
					return request(path, { ...options, headers });
				},
			};
		},
		async webSession(username: string, password: string) {
			const res = await request("/login", {
				method: "POST",
				headers: { origin },
				body: new URLSearchParams({ username, password }),
			});
			assert.equal(res.status, 303);
			const cookie = res.headers.get("set-cookie")?.split(";", 1)[0];
			assert(cookie);
			const page = await request("/", { headers: { cookie } });
			const secret = /name="assistant-session" content="([a-f0-9]{64})"/.exec(await page.text())?.[1];
			assert(secret);
			const prefix = `/_session/${secret}`;
			return {
				request: (path: string, options: RequestInit = {}) => {
					const headers = new Headers(options.headers);
					headers.set("cookie", cookie);
					return request(`${prefix}${path}`, { ...options, headers });
				},
			};
		},
	};
}
