// Test harness: the production shared web entrance in front of one backend per account.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { AdminModelStore } from "../src/main-thread/admin-model-store.ts";
import { listenMainThread } from "../src/main-thread/http.ts";
import { listenSharedWeb } from "../src/main-thread/shared-web.ts";
import { SharedWebAuthStore } from "../src/main-thread/shared-web-auth-store.ts";
import { ThreadDirectory } from "../src/main-thread/thread-directory.ts";
import { markPersonaInitialized } from "./persona-support.ts";

export const origin = "https://assistant.example.test";
export const adminPass = "assistant-admin-pass-123";
export const lxyPass = "lxy-user-pass-456";

export type OpenSession = NonNullable<Parameters<typeof ThreadDirectory.open>[0]["openSession"]>;

export type SharedAppOptions = {
	loopbackOrigin?: boolean;
	bootstrapAssistant?: { providerId: string; modelId: string; apiKey: string; baseUrl: string };
	/** Accounts left uninitialized so the one-time persona onboarding stays visible; both default to initialized. */
	personaInitialized?: Partial<Record<"assistant" | "lxy", boolean>>;
	/** Defaults to true; tests that inject `openSession` turn it off so no model policy blocks sending. */
	enableModelPolicy?: boolean;
	githubApiBaseUrl?: string;
	openSession?: (username: "assistant" | "lxy", dataDir: string) => OpenSession | undefined;
};

export function json(body: object, method: "POST" | "PUT" | "DELETE" = "POST"): RequestInit {
	return {
		method,
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	};
}

export async function startSharedApp(t: TestContext, options: SharedAppOptions = {}) {
	const root = await mkdtemp(join(tmpdir(), "pa-admin-test-"));
	const authStore = new SharedWebAuthStore(join(root, "auth.db"));
	const adminStore = new AdminModelStore(join(root, "admin.db"));
	await authStore.setPassword("assistant", adminPass);
	await authStore.setPassword("lxy", lxyPass);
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
		adminStore.close();
		authStore.close();
		await rm(root, { recursive: true, force: true });
	});

	for (const username of ["assistant", "lxy"] as const) {
		const dataDir = join(root, username);
		if (options.personaInitialized?.[username] !== false) markPersonaInitialized(dataDir);
		let modelSelection: string | undefined;
		if (username === "assistant" && options.bootstrapAssistant) {
			const boot = options.bootstrapAssistant;
			const piDir = join(dataDir, "pi");
			await mkdir(piDir, { recursive: true });
			await writeFile(
				join(piDir, "auth.json"),
				JSON.stringify({ [boot.providerId]: { type: "api_key", key: boot.apiKey } }),
			);
			await writeFile(
				join(piDir, "models.json"),
				JSON.stringify({
					providers: {
						[boot.providerId]: {
							baseUrl: boot.baseUrl,
							api: "openai-completions",
							models: [
								{
									id: boot.modelId,
									name: "Boot Chat",
									input: ["text"],
									reasoning: false,
									contextWindow: 64000,
									maxTokens: 4096,
									cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								},
							],
						},
					},
				}),
			);
			modelSelection = `${boot.providerId}/${boot.modelId}`;
		}
		const openSession = options.openSession?.(username, dataDir);
		const directory = await ThreadDirectory.open({
			dataDir,
			enableModelPolicy: options.enableModelPolicy ?? true,
			modelSelection,
			...(options.githubApiBaseUrl ? { githubApiBaseUrl: options.githubApiBaseUrl } : {}),
			...(openSession ? { openSession } : {}),
			onFatal: (error) => assert.fail(String(error)),
		});
		directories.push(directory);
		const socketPath = join(root, `${username}.sock`);
		servers.push(await listenMainThread(directory, socketPath, undefined, { trustProxyAuth: true }));
		backends.set(username, socketPath);
	}

	const port = options.loopbackOrigin ? await reserveLoopbackPort() : 0;
	const effectiveOrigin = options.loopbackOrigin ? `http://127.0.0.1:${port}` : origin;
	const entrance = await listenSharedWeb(authStore, effectiveOrigin, backends, port, { adminStore });
	servers.unshift(entrance);
	const url = `http://127.0.0.1:${(entrance.address() as AddressInfo).port}`;
	const request = (path: string, init: RequestInit = {}) =>
		fetch(`${url}${path}`, { redirect: "manual", signal: AbortSignal.timeout(10_000), ...init });
	const login = (username: string, password: string) =>
		request("/login", {
			method: "POST",
			headers: { origin: effectiveOrigin },
			body: new URLSearchParams({ username, password }),
		});

	return {
		url,
		root,
		request,
		login,
		async session(username: string, password: string) {
			const response = await login(username, password);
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
				request: (path: string, init: RequestInit & { rawPath?: string } = {}) => {
					const headers = new Headers(init.headers);
					headers.set("cookie", cookie);
					if (init.method && init.method !== "GET" && init.method !== "HEAD" && !headers.has("origin")) {
						headers.set("origin", effectiveOrigin);
					}
					const targetPath = init.rawPath ?? `${prefix}${path}`;
					return request(targetPath, { ...init, headers });
				},
			};
		},
		async loginDevice(username: string, password: string, deviceName: string, platform: string) {
			const response = await request("/api/client/login", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ username, password, deviceName, platform }),
			});
			assert.equal(response.status, 201);
			const device = (await response.json()) as {
				token: string;
				username: string;
				device: { id: string; deviceName: string; platform: string };
			};
			return {
				...device,
				request: (path: string, init: RequestInit = {}) => {
					const headers = new Headers(init.headers);
					headers.set("authorization", `Bearer ${device.token}`);
					return request(path, { ...init, headers });
				},
			};
		},
	};
}

async function reserveLoopbackPort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}
