// Exercises the assistant-only admin console, cross-user model policy push, and chat model/thinking selector (ADR 0024).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { AdminModelStore } from "../src/main-thread/admin-model-store.ts";
import { listenMainThread } from "../src/main-thread/http.ts";
import { listenSharedWeb } from "../src/main-thread/shared-web.ts";
import { SharedWebAuthStore } from "../src/main-thread/shared-web-auth-store.ts";
import { ThreadDirectory } from "../src/main-thread/thread-directory.ts";
import { Browser, CHROMIUM } from "./browser-support.ts";
import { markPersonaInitialized } from "./persona-support.ts";

const origin = "https://assistant.example.test";
const adminPass = "assistant-admin-pass-123";
const lxyPass = "lxy-user-pass-456";
const pngBytes = Buffer.from(
	"89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
	"hex",
);

test("admin console enforces assistant-only access, bootstraps initial model, manages providers/models, and preserves data isolation", async (t) => {
	const fake = await startFakeLlm(t);
	const app = await startSharedApp(t, {
		bootstrapAssistant: {
			providerId: "boot-relay",
			modelId: "boot-chat",
			apiKey: "boot-secret-key-1234",
			baseUrl: fake.baseUrl,
		},
	});

	// Anonymous access is rejected.
	assert.equal((await app.request("/admin")).headers.get("location"), "/login?next=%2Fadmin");
	assert.equal((await app.request("/api/admin/overview")).status, 401);

	const assistant = await app.session("assistant", adminPass);
	const lxy = await app.session("lxy", lxyPass);

	// Session role check and lxy denial on /admin and /api/admin/*.
	assert.deepEqual(await (await assistant.request("/api/session")).json(), {
		username: "assistant",
		isAdmin: true,
	});
	assert.deepEqual(await (await lxy.request("/api/session")).json(), {
		username: "lxy",
		isAdmin: false,
	});
	assert.equal((await lxy.request("/admin", { rawPath: "/admin" })).status, 403);
	assert.equal((await lxy.request("/api/admin/overview")).status, 403);
	assert.equal(
		(
			await lxy.request(
				"/api/admin/providers",
				json({
					id: "hack",
					kind: "custom",
					name: "hack",
					api: "openai-completions",
					baseUrl: fake.baseUrl,
					apiKey: "x",
					confirmPassword: lxyPass,
				}),
			)
		).status,
		403,
	);

	// Admin overview triggers cold-start bootstrap from assistant's initial pi config and masks the API key.
	const overviewRes = await assistant.request("/api/admin/overview");
	assert.equal(overviewRes.status, 200);
	const overview = (await overviewRes.json()) as {
		providers: Array<{ id: string; hasApiKey: boolean; apiKeyHint: string }>;
		models: Array<{ modelKey: string }>;
		users: Array<{ username: string; defaultModelKey: string | null; allowedModelKeys: string[] }>;
	};
	assert.equal(overview.providers.length, 1);
	assert.equal(overview.providers[0].id, "boot-relay");
	assert.equal(overview.providers[0].hasApiKey, true);
	assert.ok(!JSON.stringify(overview).includes("boot-secret-key-1234"));
	assert.equal(overview.users.find((u) => u.username === "assistant")?.defaultModelKey, "boot-relay/boot-chat");
	assert.equal(overview.users.find((u) => u.username === "lxy")?.defaultModelKey, "boot-relay/boot-chat");

	// Public /api/models never exposes baseUrl or apiKey.
	const publicAssistant = await (await assistant.request("/api/models")).json();
	assert.ok(!JSON.stringify(publicAssistant).includes(fake.baseUrl));
	assert.ok(!JSON.stringify(publicAssistant).includes("boot-secret-key-1234"));

	// Creating/updating a provider with an API key requires assistant password confirmation.
	const badPass = await assistant.request(
		"/api/admin/providers",
		json({
			id: "relay-two",
			kind: "custom",
			name: "Relay Two",
			api: "openai-completions",
			baseUrl: fake.baseUrl,
			apiKey: "secret-two-9876",
			enabled: true,
			confirmPassword: "wrong-password",
		}),
	);
	assert.equal(badPass.status, 403);

	const createdProvider = await assistant.request(
		"/api/admin/providers",
		json({
			id: "relay-two",
			kind: "custom",
			name: "Relay Two",
			api: "openai-completions",
			baseUrl: fake.baseUrl,
			apiKey: "secret-two-9876",
			enabled: true,
			confirmPassword: adminPass,
		}),
	);
	assert.equal(createdProvider.status, 200);

	// Editing provider display name with blank apiKey preserves existing key without password prompt.
	const renameProvider = await assistant.request(
		"/api/admin/providers",
		json({
			id: "relay-two",
			kind: "custom",
			name: "Relay Two Renamed",
			api: "openai-completions",
			baseUrl: fake.baseUrl,
			enabled: true,
		}),
	);
	assert.equal(renameProvider.status, 200);

	// Add two models under relay-two: one vision+reasoning, one text-only non-reasoning.
	assert.equal(
		(
			await assistant.request(
				"/api/admin/models",
				json({
					providerId: "relay-two",
					modelId: "smart-vision",
					displayName: "Smart Vision",
					supportsImages: true,
					reasoning: true,
					supportedThinkingLevels: ["off", "low", "medium", "high"],
					defaultThinkingLevel: "medium",
					contextWindow: 128000,
					maxTokens: 16384,
					enabled: true,
					sortOrder: 1,
				}),
			)
		).status,
		200,
	);
	assert.equal(
		(
			await assistant.request(
				"/api/admin/models",
				json({
					providerId: "relay-two",
					modelId: "fast-text",
					displayName: "Fast Text",
					supportsImages: false,
					reasoning: false,
					supportedThinkingLevels: ["off"],
					defaultThinkingLevel: "off",
					contextWindow: 64000,
					maxTokens: 8192,
					enabled: true,
					sortOrder: 2,
				}),
			)
		).status,
		200,
	);

	// Test provider connection hits the fake LLM with the preserved API key.
	const probe = (await (
		await assistant.request("/api/admin/providers/relay-two/test", json({ modelId: "fast-text" }))
	).json()) as { ok: boolean; modelId?: string };
	assert.equal(probe.ok, true);
	assert.equal(probe.modelId, "fast-text");
	assert.equal(fake.requests.at(-1)?.auth, "Bearer secret-two-9876");

	// Assign different allowed models to assistant vs lxy.
	assert.equal(
		(
			await assistant.request(
				"/api/admin/users/assistant/models",
				json({
					allowedModelKeys: ["relay-two/smart-vision", "relay-two/fast-text"],
					defaultModelKey: "relay-two/smart-vision",
				}),
			)
		).status,
		200,
	);
	assert.equal(
		(
			await assistant.request(
				"/api/admin/users/lxy/models",
				json({
					allowedModelKeys: ["relay-two/fast-text"],
					defaultModelKey: "relay-two/fast-text",
				}),
			)
		).status,
		200,
	);

	const lxyModels = (await (await lxy.request("/api/models")).json()) as {
		defaultModelKey: string;
		models: Array<{ modelKey: string }>;
	};
	assert.equal(lxyModels.defaultModelKey, "relay-two/fast-text");
	assert.deepEqual(
		lxyModels.models.map((m) => m.modelKey),
		["relay-two/fast-text"],
	);

	// Disabling a model that is currently lxy's default returns 409 default_model_in_use until replacementDefaults is given.
	const conflict = (await (
		await assistant.request("/api/admin/models/delete", json({ modelKey: "relay-two/fast-text" }))
	).json()) as { code?: string; affectedUsers?: Array<{ username: string }> };
	assert.equal(conflict.code, "default_model_in_use");
	assert.deepEqual(
		conflict.affectedUsers?.map((u) => u.username),
		["lxy"],
	);
});

test("disabling models or providers purges stale user_allowed_models and never blocks assigning new custom models", async (t) => {
	const fake = await startFakeLlm(t);
	const app = await startSharedApp(t);
	const assistant = await app.session("assistant", adminPass);

	// Create two providers and two models, assign both to assistant.
	for (const id of ["prov-a", "prov-b"]) {
		assert.equal(
			(
				await assistant.request(
					"/api/admin/providers",
					json({
						id,
						kind: "custom",
						name: id,
						api: "openai-completions",
						baseUrl: fake.baseUrl,
						apiKey: `${id}-key-1234`,
						enabled: true,
						confirmPassword: adminPass,
					}),
				)
			).status,
			200,
		);
		assert.equal(
			(
				await assistant.request(
					"/api/admin/models",
					json({
						providerId: id,
						modelId: "m1",
						displayName: `${id} M1`,
						supportsImages: false,
						reasoning: false,
						supportedThinkingLevels: ["off"],
						defaultThinkingLevel: "off",
						contextWindow: 64000,
						maxTokens: 4096,
						enabled: true,
						sortOrder: 1,
					}),
				)
			).status,
			200,
		);
	}
	assert.equal(
		(
			await assistant.request(
				"/api/admin/users/assistant/models",
				json({
					allowedModelKeys: ["prov-a/m1", "prov-b/m1"],
					defaultModelKey: "prov-b/m1",
				}),
			)
		).status,
		200,
	);

	// Disable prov-a/m1 (not default). overview() must drop it from assistant's allowedModelKeys.
	assert.equal(
		(
			await assistant.request(
				"/api/admin/models",
				json({
					providerId: "prov-a",
					modelId: "m1",
					displayName: "prov-a M1",
					supportsImages: false,
					reasoning: false,
					supportedThinkingLevels: ["off"],
					defaultThinkingLevel: "off",
					contextWindow: 64000,
					maxTokens: 4096,
					enabled: false,
					sortOrder: 1,
				}),
			)
		).status,
		200,
	);

	// Add a new custom provider + model, then assign it alongside the remaining enabled model.
	assert.equal(
		(
			await assistant.request(
				"/api/admin/providers",
				json({
					id: "baidu",
					kind: "custom",
					name: "Baidu",
					api: "openai-completions",
					baseUrl: fake.baseUrl,
					apiKey: "baidu-key-1234",
					enabled: true,
					confirmPassword: adminPass,
				}),
			)
		).status,
		200,
	);
	assert.equal(
		(
			await assistant.request(
				"/api/admin/models",
				json({
					providerId: "baidu",
					modelId: "custom-flash",
					displayName: "Custom Flash",
					supportsImages: false,
					reasoning: false,
					supportedThinkingLevels: ["off"],
					defaultThinkingLevel: "off",
					contextWindow: 128000,
					maxTokens: 8192,
					enabled: true,
					sortOrder: 2,
				}),
			)
		).status,
		200,
	);

	const afterDisable = (await (await assistant.request("/api/admin/overview")).json()) as {
		users: Array<{ username: string; allowedModelKeys: string[]; defaultModelKey: string | null }>;
	};
	const assistantOverview = afterDisable.users.find((u) => u.username === "assistant");
	assert.deepEqual(assistantOverview?.allowedModelKeys, ["prov-b/m1"]);

	// Saving the overview's allowedModelKeys + newly added custom model succeeds and propagates to /api/models.
	const saveRes = await assistant.request(
		"/api/admin/users/assistant/models",
		json({
			allowedModelKeys: [...(assistantOverview?.allowedModelKeys ?? []), "baidu/custom-flash"],
			defaultModelKey: assistantOverview?.defaultModelKey ?? "prov-b/m1",
		}),
	);
	assert.equal(saveRes.status, 200);
	const publicModels = (await (await assistant.request("/api/models")).json()) as {
		models: Array<{ modelKey: string }>;
	};
	assert.deepEqual(
		publicModels.models.map((m) => m.modelKey),
		["prov-b/m1", "baidu/custom-flash"],
	);

	// Legacy DB with pre-existing stale disabled row in user_allowed_models is also filtered in overview().
	const root = await mkdtemp(join(tmpdir(), "pa-admin-stale-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const dbPath = join(root, "admin.db");
	const store = new AdminModelStore(dbPath);
	t.after(() => store.close());
	assert.equal(
		store.upsertProvider({
			id: "p1",
			kind: "custom",
			builtinProviderId: null,
			name: "P1",
			api: "openai-completions",
			baseUrl: fake.baseUrl,
			apiKey: "k1",
			enabled: true,
		}).kind,
		"saved",
	);
	for (const modelId of ["enabled-m", "disabled-m"]) {
		assert.equal(
			store.upsertModel({
				providerId: "p1",
				modelId,
				displayName: modelId,
				api: "openai-completions",
				supportsImages: false,
				reasoning: false,
				supportedThinkingLevels: ["off"],
				defaultThinkingLevel: "off",
				contextWindow: 64000,
				maxTokens: 4096,
				enabled: true,
				sortOrder: 1,
			}).kind,
			"saved",
		);
	}
	assert.equal(store.setUserModels("assistant", ["p1/enabled-m", "p1/disabled-m"], "p1/enabled-m").kind, "saved");
	// Simulate pre-fix state: model disabled without deleting from user_allowed_models.
	const rawDb = new DatabaseSync(dbPath);
	rawDb.prepare("UPDATE catalog_models SET enabled = 0 WHERE model_key = ?").run("p1/disabled-m");
	rawDb.close();
	assert.deepEqual(store.overview().users.find((u) => u.username === "assistant")?.allowedModelKeys, ["p1/enabled-m"]);
});

test("per-thread model & thinking persistence, in-flight snapshot preservation, fallback, vision guard, and account control", async (t) => {
	const fake = await startFakeLlm(t);
	const app = await startSharedApp(t);
	const assistant = await app.session("assistant", adminPass);
	const lxy = await app.session("lxy", lxyPass);

	// Configure provider + two models.
	await assistant.request(
		"/api/admin/providers",
		json({
			id: "relay",
			kind: "custom",
			name: "Relay",
			api: "openai-completions",
			baseUrl: fake.baseUrl,
			apiKey: "relay-key-1111",
			enabled: true,
			confirmPassword: adminPass,
		}),
	);
	await assistant.request(
		"/api/admin/models",
		json({
			providerId: "relay",
			modelId: "model-a",
			displayName: "Model A",
			supportsImages: true,
			reasoning: true,
			supportedThinkingLevels: ["off", "low", "medium", "high"],
			defaultThinkingLevel: "medium",
			contextWindow: 128000,
			maxTokens: 16384,
			enabled: true,
			sortOrder: 1,
		}),
	);
	await assistant.request(
		"/api/admin/models",
		json({
			providerId: "relay",
			modelId: "model-b",
			displayName: "Model B",
			supportsImages: false,
			reasoning: false,
			supportedThinkingLevels: ["off"],
			defaultThinkingLevel: "off",
			contextWindow: 64000,
			maxTokens: 8192,
			enabled: true,
			sortOrder: 2,
		}),
	);
	await assistant.request(
		"/api/admin/users/assistant/models",
		json({
			allowedModelKeys: ["relay/model-a", "relay/model-b"],
			defaultModelKey: "relay/model-a",
		}),
	);
	await assistant.request(
		"/api/admin/users/lxy/models",
		json({
			allowedModelKeys: ["relay/model-b"],
			defaultModelKey: "relay/model-b",
		}),
	);

	// Create a side thread for assistant and set main=model-a(high), side=model-b(off).
	const sideRes = await assistant.request("/api/threads", json({ title: "Fast Side" }));
	assert.equal(sideRes.status, 201);
	const { id: sideId } = (await sideRes.json()) as { id: string };

	assert.equal(
		(await assistant.request("/api/main/model", json({ modelKey: "relay/model-a", thinkingLevel: "high" }))).status,
		200,
	);
	assert.equal(
		(await assistant.request(`/api/threads/${sideId}/model`, json({ modelKey: "relay/model-b" }))).status,
		200,
	);

	// Send on side thread -> uses model-b.
	assert.equal(
		(await assistant.request(`/api/threads/${sideId}/messages`, json({ requestId: "side-1", text: "hi fast" })))
			.status,
		202,
	);
	await waitFor(
		async () =>
			(await (await assistant.request(`/api/threads/${sideId}`)).json()) as { requests: Array<{ status: string }> },
		({ requests }) => requests[0]?.status === "completed",
	);
	assert.equal(fake.requests.at(-1)?.model, "model-b");

	// Hold an in-flight request on main thread using model-a(high); remove model-a mid-flight.
	fake.holdNext();
	assert.equal(
		(await assistant.request("/api/main/messages", json({ requestId: "main-hold", text: "hold me" }))).status,
		202,
	);
	await fake.waitForHold();
	assert.equal(fake.requests.at(-1)?.model, "model-a");
	assert.equal(fake.requests.at(-1)?.reasoningEffort, "high");

	// Remove model-a from assistant's allowed models while main-hold is still streaming.
	assert.equal(
		(
			await assistant.request(
				"/api/admin/users/assistant/models",
				json({
					allowedModelKeys: ["relay/model-b"],
					defaultModelKey: "relay/model-b",
				}),
			)
		).status,
		200,
	);
	fake.releaseHold();
	await waitFor(
		async () => (await (await assistant.request("/api/main")).json()) as { requests: Array<{ status: string }> },
		({ requests }) => requests[0]?.status === "completed",
	);

	// Next request on main thread automatically falls back to model-b.
	const mainSnapshot = (await (await assistant.request("/api/main")).json()) as {
		modelSelection?: { effectiveModelKey: string | null; fallbackApplied: boolean };
	};
	assert.equal(mainSnapshot.modelSelection?.effectiveModelKey, "relay/model-b");
	assert.equal(mainSnapshot.modelSelection?.fallbackApplied, true);

	assert.equal(
		(await assistant.request("/api/main/messages", json({ requestId: "main-next", text: "after fallback" }))).status,
		202,
	);
	await waitFor(
		async () => (await (await assistant.request("/api/main")).json()) as { requests: Array<{ status: string }> },
		({ requests }) => requests.length === 2 && requests[1]?.status === "completed",
	);
	assert.equal(fake.requests.at(-1)?.model, "model-b");

	// Non-vision model blocks sending a staged PNG attachment.
	const fileId = "img-1";
	assert.equal(
		(
			await lxy.request(`/api/main/attachments/${fileId}`, {
				method: "PUT",
				headers: {
					origin,
					"content-type": "application/octet-stream",
					"x-upload-request": "img-req",
					"x-filename": "pic.png",
				},
				body: pngBytes,
			})
		).status,
		201,
	);
	const digest = createHash("sha256").update(`${fileId}\n`).digest("hex");
	const visionReject = await lxy.request(
		"/api/main/messages",
		json({ requestId: "img-req", text: "look at this", attachmentDigest: digest }),
	);
	assert.equal(visionReject.status, 409);
	assert.match(await visionReject.text(), /不支持图片输入/);

	// Empty available models blocks sending.
	assert.equal(
		(await assistant.request("/api/admin/users/lxy/models", json({ allowedModelKeys: [], defaultModelKey: null })))
			.status,
		200,
	);
	const noModelReject = await lxy.request("/api/main/messages", json({ requestId: "no-model", text: "hello" }));
	assert.equal(noModelReject.status, 409);
	assert.match(await noModelReject.text(), /暂无可用模型/);

	// Account management: cannot disable assistant, disabling lxy revokes session + stream while keeping data.
	const lxyThread = await lxy.request("/api/threads", json({ title: "Lxy Saved Thread" }));
	assert.equal(lxyThread.status, 201);
	const lxyStream = await lxy.request("/api/threads/events");
	assert.equal(lxyStream.status, 200);
	const reader = lxyStream.body?.getReader();
	assert(reader);
	await reader.read();

	assert.equal(
		(
			await assistant.request(
				"/api/admin/users/assistant/access",
				json({ mode: "disable", confirmPassword: adminPass }),
			)
		).status,
		400,
	);
	assert.equal(
		(await assistant.request("/api/admin/users/lxy/access", json({ mode: "disable", confirmPassword: adminPass })))
			.status,
		200,
	);
	await assert.rejects(reader.read());
	assert.equal((await lxy.request("/auth/session")).status, 401);

	assert.equal(
		(await assistant.request("/api/admin/users/lxy/access", json({ mode: "enable", confirmPassword: adminPass })))
			.status,
		200,
	);
	const nextLxyPass = `${lxyPass}-rotated`;
	assert.equal(
		(
			await assistant.request(
				"/api/admin/users/lxy/password",
				json({ newPassword: nextLxyPass, confirmPassword: adminPass }),
			)
		).status,
		200,
	);
	assert.equal((await app.login("lxy", lxyPass)).status, 401);
	const lxyRelogin = await app.session("lxy", nextLxyPass);
	assert.match(await (await lxyRelogin.request("/api/threads")).text(), /Lxy Saved Thread/);
});

test(
	"browser UI renders admin nav for assistant only, combined model+thinking popover, single-model badge, and vision pre-send guard",
	{ skip: !CHROMIUM, timeout: 45_000 },
	async (t) => {
		const fake = await startFakeLlm(t);
		const app = await startSharedApp(t, { loopbackOrigin: true });
		const assistant = await app.session("assistant", adminPass);
		await assistant.request(
			"/api/admin/providers",
			json({
				id: "relay",
				kind: "custom",
				name: "Relay",
				api: "openai-completions",
				baseUrl: fake.baseUrl,
				apiKey: "browser-key-9999",
				enabled: true,
				confirmPassword: adminPass,
			}),
		);
		await assistant.request(
			"/api/admin/models",
			json({
				providerId: "relay",
				modelId: "pro-vision",
				displayName: "Pro Vision",
				supportsImages: true,
				reasoning: true,
				supportedThinkingLevels: ["off", "low", "medium", "high"],
				defaultThinkingLevel: "medium",
				contextWindow: 128000,
				maxTokens: 16384,
				enabled: true,
				sortOrder: 1,
			}),
		);
		await assistant.request(
			"/api/admin/models",
			json({
				providerId: "relay",
				modelId: "lite-text",
				displayName: "Lite Text",
				supportsImages: false,
				reasoning: false,
				supportedThinkingLevels: ["off"],
				defaultThinkingLevel: "off",
				contextWindow: 64000,
				maxTokens: 8192,
				enabled: true,
				sortOrder: 2,
			}),
		);
		await assistant.request(
			"/api/admin/users/assistant/models",
			json({
				allowedModelKeys: ["relay/pro-vision", "relay/lite-text"],
				defaultModelKey: "relay/pro-vision",
			}),
		);
		await assistant.request(
			"/api/admin/users/lxy/models",
			json({
				allowedModelKeys: ["relay/lite-text"],
				defaultModelKey: "relay/lite-text",
			}),
		);

		// Profile 1: assistant navigates to /admin and uses combined model + thinking popover in chat.
		const browser = await Browser.start();
		t.after(() => browser.close());
		await browser.setViewport(390, 844);
		await browser.open(`${app.url}/login`);
		await browser.evaluate(`(() => {
			document.querySelector('input[name="username"]').value = ${JSON.stringify("assistant")};
			document.querySelector('input[name="password"]').value = ${JSON.stringify(adminPass)};
			document.querySelector("form").submit();
		})()`);
		await browser.waitFor(`document.querySelector("#model-selector-btn")`, 5000, "model button visible");
		assert.match(
			await browser.evaluate<string>(`document.querySelector("#model-selector-btn").textContent`),
			/Pro Vision · 中/,
		);
		assert.equal(await browser.evaluate<boolean>(`Boolean(document.querySelector(".admin-link"))`), true);

		// Open combined popover, switch thinking to 高, then switch model to Lite Text, then back to Pro Vision.
		await browser.evaluate(`document.querySelector("#model-selector-btn").click()`);
		await browser.waitFor(`document.querySelector("#model-popover")`, 3000, "model popover open");
		await browser.evaluate(`document.querySelector('[data-thinking-level="high"]').click()`);
		await browser.waitFor(
			`document.querySelector("#model-selector-btn").textContent.includes("Pro Vision · 高")`,
			3000,
			"thinking level updated",
		);
		await browser.evaluate(
			`Array.from(document.querySelectorAll(".model-option-btn")).find((el) => el.textContent.includes("Lite Text")).click()`,
		);
		await browser.waitFor(
			`document.querySelector("#model-selector-btn").textContent.trim() === "Lite Text" && !document.querySelector(".thinking-pill-grid")`,
			3000,
			"switched to non-reasoning model",
		);
		await browser.evaluate(
			`Array.from(document.querySelectorAll(".model-option-btn")).find((el) => el.textContent.includes("Pro Vision")).click()`,
		);
		await browser.waitFor(
			`document.querySelector("#model-selector-btn").textContent.includes("Pro Vision · 中")`,
			3000,
			"switched back adopts default thinking",
		);

		// Navigate to /admin via sidebar link.
		await browser.evaluate(`document.querySelector("#thread-menu").click()`);
		await browser.evaluate(`document.querySelector(".admin-link").click()`);
		await browser.waitFor(`document.querySelector("#add-provider-btn")`, 5000, "admin view loaded");
		assert.equal(await browser.evaluate<number>(`document.querySelectorAll("h1").length`), 1);
		assert.notEqual(
			await browser.evaluate<string>(`getComputedStyle(document.querySelector(".admin-page")).paddingLeft`),
			"0px",
		);
		assert.match(await browser.evaluate<string>(`document.body.textContent`), /Pro Vision/);
		assert.deepEqual(browser.consoleErrors(), []);

		// Profile 2: lxy has no admin link, sees single-model read-only badge, and cannot send PNG on text-only model.
		const lxyBrowser = await Browser.start();
		t.after(() => lxyBrowser.close());
		await lxyBrowser.open(`${app.url}/login`);
		await lxyBrowser.evaluate(`(() => {
			document.querySelector('input[name="username"]').value = ${JSON.stringify("lxy")};
			document.querySelector('input[name="password"]').value = ${JSON.stringify(lxyPass)};
			document.querySelector("form").submit();
		})()`);
		await lxyBrowser.waitFor(`document.querySelector("#model-selector-badge")`, 5000, "read-only badge visible");
		assert.equal(await lxyBrowser.evaluate<boolean>(`Boolean(document.querySelector(".admin-link"))`), false);
		assert.equal(await lxyBrowser.evaluate<boolean>(`Boolean(document.querySelector("#model-selector-btn"))`), false);
		assert.equal(
			await lxyBrowser.evaluate<string>(`document.querySelector("#model-selector-badge").textContent.trim()`),
			"Lite Text",
		);
		await lxyBrowser.evaluate(`(() => {
			const dt = new DataTransfer();
			dt.items.add(new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", { type: "image/png" }));
			const input = document.querySelector("#attachment-input");
			input.files = dt.files;
			input.dispatchEvent(new Event("change", { bubbles: true }));
		})()`);
		await lxyBrowser.waitFor(`!document.querySelector("#attachment-draft").hidden`, 3000, "draft attachment visible");
		await lxyBrowser.evaluate(`document.querySelector("#send").click()`);
		await lxyBrowser.waitFor(
			`document.querySelector("#notice").textContent.includes("不支持图片输入")`,
			3000,
			"vision guard notice shown before upload",
		);
		assert.deepEqual(lxyBrowser.consoleErrors(), []);
	},
);

async function startSharedApp(
	t: TestContext,
	options: {
		loopbackOrigin?: boolean;
		bootstrapAssistant?: { providerId: string; modelId: string; apiKey: string; baseUrl: string };
	} = {},
) {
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

	for (const username of ["assistant", "lxy"]) {
		const dataDir = join(root, username);
		markPersonaInitialized(dataDir);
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
		const directory = await ThreadDirectory.open({
			dataDir,
			enableModelPolicy: true,
			modelSelection,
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
	};
}

async function startFakeLlm(t: TestContext) {
	const requests: Array<{ auth?: string; model?: string; reasoningEffort?: string }> = [];
	let holdGate: { resolve: () => void } | null = null;
	let waitHoldSignal: (() => void) | null = null;
	let shouldHold = false;

	const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
			model?: string;
			stream?: boolean;
			reasoning_effort?: string;
		};
		requests.push({
			auth: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
			model: body.model,
			reasoningEffort: body.reasoning_effort,
		});
		if (shouldHold) {
			shouldHold = false;
			waitHoldSignal?.();
			waitHoldSignal = null;
			await new Promise<void>((resolve) => {
				holdGate = { resolve };
			});
		}
		if (body.stream) {
			res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
			const id = "chatcmpl-test";
			const model = body.model ?? "unknown";
			res.write(
				`data: ${JSON.stringify({
					id,
					object: "chat.completion.chunk",
					model,
					choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }],
				})}\n\n`,
			);
			res.write(
				`data: ${JSON.stringify({
					id,
					object: "chat.completion.chunk",
					model,
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				})}\n\n`,
			);
			res.end("data: [DONE]\n\n");
			return;
		}
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: "chatcmpl-test",
				object: "chat.completion",
				model: body.model ?? "unknown",
				choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
			}),
		);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(
		() =>
			new Promise<void>((done) => {
				holdGate?.resolve();
				server.close(() => done());
				server.closeAllConnections();
			}),
	);
	const port = (server.address() as AddressInfo).port;
	return {
		baseUrl: `http://127.0.0.1:${port}/v1`,
		requests,
		holdNext() {
			shouldHold = true;
		},
		waitForHold() {
			return new Promise<void>((resolve) => {
				if (holdGate) resolve();
				else waitHoldSignal = resolve;
			});
		},
		releaseHold() {
			holdGate?.resolve();
			holdGate = null;
		},
	};
}

function json(body: object, method: "POST" | "DELETE" = "POST"): RequestInit {
	return {
		method,
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	};
}

async function reserveLoopbackPort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}

async function waitFor<T>(load: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
	for (let i = 0; i < 60; i++) {
		const value = await load();
		if (ready(value)) return value;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error("timed out waiting for expected state");
}
