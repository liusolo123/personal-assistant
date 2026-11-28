// Real Chromium + shared web entrance + built SPA: persona entry, panel, name linkage, onboarding and draft cards (ADR 0040).
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	InMemoryCredentialStore,
	type Message,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { openPiSession } from "../src/main-thread/pi-session.ts";
import { Browser, type Browser as BrowserType, CHROMIUM } from "./browser-support.ts";
import { adminPass, json, type OpenSession, startSharedApp } from "./shared-app.ts";

const skip = CHROMIUM === undefined ? "CHROMIUM_BIN is not set" : false;

type ToolResult = { isError?: boolean; text: string };
type Plan = (text: string, results: ToolResult[]) => ReturnType<typeof fauxAssistantMessage>;
type DraftArgs = {
	userAddress?: string;
	assistantName?: string;
	stylePresets?: string[];
	styleNotes?: string;
	basePersona?: string;
	keepDefault?: boolean;
};

const draftCall = (fields: DraftArgs) => fauxAssistantMessage([fauxToolCall("submit_persona_draft", fields)]);

function createOpenSession(dataDir: string, plan: Plan): OpenSession {
	return async (
		manager,
		_id,
		_tool,
		_history,
		_memory,
		_goals,
		_search,
		_output,
		_scheduledJobs,
		persona,
		personaDraft,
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
				return plan(text, results);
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

async function login(browser: BrowserType, url: string): Promise<void> {
	await browser.open(`${url}/login`);
	await browser.evaluate(`(() => {
		document.querySelector('input[name="username"]').value = "assistant";
		document.querySelector('input[name="password"]').value = ${JSON.stringify(adminPass)};
		document.querySelector("form").submit();
	})()`);
	await browser.waitFor(
		`document.querySelector("#message") !== null && document.querySelector("#persona-btn") !== null`,
		10_000,
		"the chat shell",
	);
}

async function setField(browser: BrowserType, selector: string, value: string): Promise<void> {
	await browser.evaluate(`(() => {
		const element = document.querySelector(${JSON.stringify(selector)});
		const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
		Object.getOwnPropertyDescriptor(prototype, "value").set.call(element, ${JSON.stringify(value)});
		element.dispatchEvent(new Event("input", { bubbles: true }));
	})()`);
}

async function sendMessage(browser: BrowserType, text: string): Promise<void> {
	await browser.evaluate(`document.querySelector("#message").focus()`);
	await browser.insertText(text);
	await browser.press("Enter");
	await browser.waitFor(
		`document.querySelector("#messages").innerText.includes(${JSON.stringify(text)})`,
		5000,
		`the sent message ${text}`,
	);
}

test(
	"persona entry shows only in chat, the panel keeps the composer draft, and a save renames the assistant",
	{ skip, timeout: 60_000 },
	async (t) => {
		const app = await startSharedApp(t, {
			loopbackOrigin: true,
			personaInitialized: { assistant: false },
			enableModelPolicy: false,
		});
		const browser = await Browser.start();
		t.after(() => browser.close());
		await browser.setViewport(1280, 900);
		await login(browser, app.url);

		// The one-time guide lands as an assistant-only system message without proactive badges.
		const onboarding = '.turn[data-display-kind="persona_onboarding"]';
		await browser.waitFor(`document.querySelector('${onboarding}')`, 8000, "the onboarding guide");
		assert.match(
			await browser.evaluate(`document.querySelector('${onboarding}').innerText`),
			/你还没有为我配置角色设定/,
		);
		assert.equal(await browser.evaluate(`Boolean(document.querySelector('${onboarding} .user'))`), false);
		assert.equal(await browser.evaluate(`Boolean(document.querySelector('${onboarding} .proactive-badge'))`), false);

		// The floating entry exists on chat pages only.
		for (const [link, title] of [
			["goal-link", "#page-title"],
			["tasks-link", "#tasks-title"],
			["memory-link", "#memory-title"],
			["admin-link", "#admin-title"],
		] as const) {
			await browser.evaluate(`document.querySelector("#thread-menu").click()`);
			await browser.evaluate(`document.querySelector(".${link}").click()`);
			await browser.waitFor(`document.querySelector("${title}")`, 8000, `the ${link} view`);
			assert.equal(
				await browser.evaluate(`Boolean(document.querySelector("#persona-btn"))`),
				false,
				`${link} still shows the persona entry`,
			);
		}

		// Back to the main thread, type an unsent draft, then open the panel.
		await browser.evaluate(`document.querySelector("#thread-menu").click()`);
		await browser.evaluate(`document.querySelector('.thread-row[data-kind="main"]').click()`);
		await browser.waitFor(
			`document.querySelector("#persona-btn") !== null && !document.querySelector(".chat-stage").hidden`,
			5000,
			"the chat view",
		);
		await browser.evaluate(`document.querySelector("#message").focus()`);
		await browser.insertText("未发送的草稿");
		await browser.evaluate(`document.querySelector("#persona-btn").click()`);
		await browser.waitFor(`document.querySelector("#persona-panel")?.open === true`, 3000, "the persona panel");
		assert.equal(
			await browser.evaluate(`document.querySelector("#persona-panel").getAttribute("aria-labelledby")`),
			"persona-title",
		);
		assert.equal(
			await browser.evaluate(`(() => {
				const rect = document.querySelector("#persona-panel").getBoundingClientRect();
				return rect.width === window.innerWidth && rect.height === window.innerHeight;
			})()`),
			true,
			"the panel covers the viewport",
		);

		// A server-side validation failure lands on the field and at the panel top, and reset clears every field.
		await setField(browser, '#persona-panel textarea[name="basePersona"]', "设".repeat(801));
		await browser.evaluate(`document.querySelector('#persona-panel button[type="submit"]').click()`);
		await browser.waitFor(
			`document.querySelector('#persona-panel textarea[name="basePersona"]')?.closest(".persona-field")?.querySelector(".persona-field-error")?.innerText.includes("最多 800 个字")`,
			8000,
			"the per-field save error",
		);
		assert.match(await browser.evaluate(`document.querySelector("#persona-error").innerText`), /角色设定格式不正确/);
		await browser.evaluate(`document.querySelector("#persona-panel .btn-subtle").click()`);
		assert.equal(
			await browser.evaluate(`document.querySelector('#persona-panel textarea[name="basePersona"]').value`),
			"",
		);
		assert.match(
			await browser.evaluate(
				`document.querySelector('#persona-panel textarea[name="basePersona"]').closest(".persona-field").innerText`,
			),
			/0\/800/,
		);
		assert.equal(
			await browser.evaluate(
				`document.querySelector('#persona-panel textarea[name="basePersona"]').closest(".persona-field").querySelector(".persona-field-error").innerText`,
			),
			"",
		);

		// Four optional fields: counters, preset chips, dirty indicator.
		await setField(browser, '#persona-panel input[name="assistantName"]', "小助");
		await setField(browser, '#persona-panel textarea[name="styleNotes"]', "先给结论");
		await browser.evaluate(`document.querySelector('#persona-panel [data-preset="warm"]').click()`);
		assert.equal(
			await browser.evaluate(
				`document.querySelector('#persona-panel [data-preset="warm"]').getAttribute("aria-pressed")`,
			),
			"true",
		);
		assert.equal(
			await browser.evaluate(`document.querySelector("#persona-panel").innerText.includes("有未保存的更改")`),
			true,
		);
		assert.equal(
			await browser.evaluate(`document.querySelector('#persona-panel input[name="assistantName"]').value.length`),
			2,
		);

		await browser.evaluate(`document.querySelector('#persona-panel button[type="submit"]').click()`);
		await browser.waitFor(
			`document.querySelector(".reply-head .meta")?.innerText.includes("小助")`,
			8000,
			"the assistant name to apply",
		);
		assert.equal(await browser.evaluate(`document.querySelector("#message").placeholder`), "发消息给小助");
		assert.match(await browser.evaluate(`document.querySelector(".panel-brand").textContent`), /Clio/);
		assert.match(await browser.evaluate(`document.title`), /Clio/);

		// Closing with Escape returns to the same conversation with composer text and panel values intact.
		await browser.press("Escape");
		await browser.waitFor(`!document.querySelector("#persona-panel").open`, 3000, "the panel to close");
		assert.equal(await browser.evaluate(`document.querySelector("#message").value`), "未发送的草稿");
		await browser.evaluate(`document.querySelector("#persona-btn").click()`);
		await browser.waitFor(`document.querySelector("#persona-panel")?.open === true`, 3000, "the reopened panel");
		assert.equal(
			await browser.evaluate(`document.querySelector('#persona-panel input[name="assistantName"]').value`),
			"小助",
		);
		assert.equal(
			await browser.evaluate(`document.querySelector("#persona-panel").innerText.includes("有未保存的更改")`),
			false,
		);
		await browser.evaluate(`document.querySelector("#persona-panel .persona-header button").click()`);
		await browser.waitFor(`!document.querySelector("#persona-panel").open`, 3000, "the close button to close");
		assert.equal(await browser.evaluate(`document.querySelector("#message").value`), "未发送的草稿");
		assert.deepEqual(browser.consoleErrors(), []);
	},
);

const draftPlan: Plan = (text, results) => {
	if (results.length > 0) return fauxAssistantMessage("已整理成草案，请确认。");
	if (text.includes("陛下")) {
		return draftCall({
			userAddress: "陛下",
			assistantName: "小助",
			stylePresets: ["concise"],
			styleNotes: "",
			basePersona: "",
		});
	}
	return draftCall({
		userAddress: "老板",
		assistantName: "小助",
		stylePresets: ["warm"],
		styleNotes: "先给结论",
		basePersona: "",
	});
};

test(
	"draft cards preview fields, old drafts turn into replaced, and confirming saves and locks the persona",
	{ skip, timeout: 60_000 },
	async (t) => {
		const app = await startSharedApp(t, {
			loopbackOrigin: true,
			personaInitialized: { assistant: false },
			enableModelPolicy: false,
			openSession: (_username, dataDir) => createOpenSession(dataDir, draftPlan),
		});
		const browser = await Browser.start();
		t.after(() => browser.close());
		await browser.setViewport(1280, 900);
		await login(browser, app.url);
		await browser.waitFor(
			`document.querySelector('.turn[data-display-kind="persona_onboarding"]')`,
			8000,
			"the onboarding guide",
		);

		await sendMessage(browser, "以后叫我老板，你叫小助");
		await browser.waitFor(`document.querySelectorAll('.persona-draft').length === 1`, 8000, "the first draft card");
		const firstCard = "document.querySelectorAll('.persona-draft')[0]";
		assert.match(await browser.evaluate(`${firstCard}.innerText`), /老板/);
		assert.match(await browser.evaluate(`${firstCard}.innerText`), /小助/);
		assert.match(await browser.evaluate(`${firstCard}.innerText`), /温暖陪伴/);
		assert.match(await browser.evaluate(`${firstCard}.innerText`), /确认保存/);

		await sendMessage(browser, "改一下，叫我陛下");
		await browser.waitFor(
			`document.querySelectorAll('.persona-draft').length === 2 && document.querySelectorAll('.persona-draft')[0].dataset.status === "superseded"`,
			8000,
			"the replaced draft status",
		);
		assert.match(await browser.evaluate(`${firstCard}.innerText`), /已被新的草案取代/);
		assert.equal(
			await browser.evaluate(
				`Boolean(document.querySelectorAll('.persona-draft')[0].querySelector(".persona-draft-confirm"))`,
			),
			false,
		);

		await browser.evaluate(
			`document.querySelector('.persona-draft[data-status="pending"] .persona-draft-confirm').click()`,
		);
		await browser.waitFor(
			`document.querySelector('.persona-draft[data-status="confirmed"]') !== null`,
			8000,
			"the confirmed draft status",
		);
		assert.match(
			await browser.evaluate(`document.querySelector('.persona-draft[data-status="confirmed"]').innerText`),
			/已保存/,
		);
		await browser.waitFor(
			`document.querySelector(".reply-head .meta")?.innerText.includes("小助")`,
			5000,
			"the assistant name to apply",
		);
		assert.equal(await browser.evaluate(`document.querySelector("#message").placeholder`), "发消息给小助");

		// Locked: a later request can no longer produce a draft card.
		const cards = await browser.evaluate<number>(`document.querySelectorAll(".persona-draft").length`);
		await sendMessage(browser, "好的");
		await browser.waitFor(
			`document.querySelector("#messages").innerText.includes("已整理成草案，请确认。")`,
			5000,
			"the follow-up reply",
		);
		assert.equal(await browser.evaluate<number>(`document.querySelectorAll(".persona-draft").length`), cards);
		assert.deepEqual(browser.consoleErrors(), []);
	},
);

test(
	"a manual save in another tab expires the pending draft and refreshes name and panel through the persona event",
	{ skip, timeout: 60_000 },
	async (t) => {
		const app = await startSharedApp(t, {
			loopbackOrigin: true,
			personaInitialized: { assistant: false },
			enableModelPolicy: false,
			openSession: (_username, dataDir) => createOpenSession(dataDir, draftPlan),
		});
		const assistant = await app.session("assistant", adminPass);
		const browser = await Browser.start();
		t.after(() => browser.close());
		await browser.setViewport(1280, 900);
		await login(browser, app.url);
		await browser.waitFor(
			`document.querySelector('.turn[data-display-kind="persona_onboarding"]')`,
			8000,
			"the onboarding guide",
		);

		await sendMessage(browser, "以后叫我老板");
		await browser.waitFor(
			`document.querySelector('.persona-draft[data-status="pending"]')`,
			8000,
			"the pending draft",
		);

		// An unsent composer draft must survive the cross-tab persona event.
		await browser.evaluate(`document.querySelector("#message").focus()`);
		await browser.insertText("保持中的输入");

		// Another tab saves manually while this page keeps its draft card open.
		const saved = await assistant.request(
			"/api/persona",
			json(
				{
					userAddress: "老板",
					assistantName: "阿蓝",
					stylePresets: ["rational"],
					styleNotes: "先给结论",
					basePersona: "",
				},
				"PUT",
			),
		);
		assert.equal(saved.status, 200);
		await browser.waitFor(
			`document.querySelector('.persona-draft')?.dataset.status === "superseded"`,
			8000,
			"the manual-save expiry status",
		);
		assert.match(await browser.evaluate(`document.querySelector('.persona-draft').innerText`), /已由手动设置覆盖/);
		await browser.waitFor(
			`document.querySelector(".reply-head .meta")?.innerText.includes("阿蓝")`,
			5000,
			"the synced assistant name",
		);
		assert.equal(await browser.evaluate(`document.querySelector("#message").placeholder`), "发消息给阿蓝");
		assert.equal(await browser.evaluate(`document.querySelector("#message").value`), "保持中的输入");

		// The panel reflects the other tab's snapshot and the persona is now locked.
		await browser.evaluate(`document.querySelector("#persona-btn").click()`);
		await browser.waitFor(`document.querySelector("#persona-panel")?.open === true`, 3000, "the persona panel");
		assert.equal(
			await browser.evaluate(`document.querySelector('#persona-panel input[name="userAddress"]').value`),
			"老板",
		);
		assert.equal(
			await browser.evaluate(`document.querySelector('#persona-panel input[name="assistantName"]').value`),
			"阿蓝",
		);
		assert.equal(
			await browser.evaluate(
				`document.querySelector('#persona-panel [data-preset="rational"]').getAttribute("aria-pressed")`,
			),
			"true",
		);
		assert.equal(
			await browser.evaluate(`document.querySelector("#persona-panel").innerText.includes("还没有完成首次设定")`),
			false,
		);
		assert.deepEqual(browser.consoleErrors(), []);
	},
);
