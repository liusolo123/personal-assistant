// Render-only browser smoke: the shell fits every width, the drawer works, keys reach the controls and the
// scripted reply appears after Enter. Skipped unless CHROMIUM_BIN (or chromium-docker) is available.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Browser, CHROMIUM } from "./browser-support.ts";
import { postJson, startTestServer, waitForState } from "./helpers.ts";

const skip = CHROMIUM === undefined ? "CHROMIUM_BIN is not set" : false;

const LONG_TITLE = "这是一个非常非常长的旁聊标题，用来确认侧栏不会把布局撑破，也不会产生横向滚动条";
const LONG_TEXT = `超长消息 ${"没有空格的长文本".repeat(60)}`;

type Layout = {
	overflow: number;
	composer: boolean;
	input: boolean;
	send: boolean;
	card: boolean;
	message: boolean;
	truncated: boolean;
};

async function prepare(serverUrl: string): Promise<void> {
	await postJson(serverUrl, "/api/threads", { title: LONG_TITLE });
	await postJson(serverUrl, "/api/messages", { text: LONG_TEXT });
	await waitForState(
		serverUrl,
		(state) =>
			state.threads.some((thread) => thread.title === LONG_TITLE) &&
			state.messages.some((message) => message.text === LONG_TEXT) &&
			state.messages.filter((message) => message.role === "assistant").length >= 2,
	);
}

function assertLayout(layout: Layout, width: number): void {
	assert.ok(layout.overflow <= 1, `${width}px has horizontal scroll (${layout.overflow}px)`);
	assert.ok(layout.composer, `${width}px: the composer is clipped`);
	assert.ok(layout.input, `${width}px: the input is clipped`);
	assert.ok(layout.send, `${width}px: the send button is clipped`);
	assert.ok(layout.card, `${width}px: a card is clipped`);
	assert.ok(layout.message, `${width}px: a message is clipped`);
	assert.ok(layout.truncated, `${width}px: the long thread title is not truncated with an ellipsis`);
}

test("the shell fits 1440, 1024, 768 and 390 pixels and sends at desktop and phone widths", { skip }, async (t) => {
	const server = await startTestServer();
	const browser = await Browser.start();
	t.after(async () => {
		await browser.close();
		await server.close();
	});
	await prepare(server.url);

	for (const width of [1440, 1024, 768, 390]) {
		await browser.setViewport(width, 900);
		await browser.open(server.url);
		await browser.waitFor(`document.querySelectorAll(".thread").length === 3`, 5000, `three threads at ${width}px`);
		const layout = await browser.evaluate<Layout>(`(() => {
			const fits = (selector) => {
				const element = document.querySelector(selector);
				if (!element) return false;
				const rect = element.getBoundingClientRect();
				return rect.left >= -1 && rect.right <= innerWidth + 1;
			};
			const title = Array.from(document.querySelectorAll(".thread .t-title")).find((element) =>
				element.textContent.startsWith("这是一个非常"),
			);
			return {
				overflow: document.documentElement.scrollWidth - innerWidth,
				composer: fits(".composer"),
				input: fits("#input"),
				send: fits("#send"),
				card: fits(".card"),
				message: fits(".msg"),
				truncated: title !== undefined && title.scrollWidth > title.clientWidth,
			};
		})()`);
		assertLayout(layout, width);
	}

	let assistants = await browser.evaluate<number>(`document.querySelectorAll(".msg:not(.user) .bubble").length`);
	for (const width of [1440, 390]) {
		await browser.setViewport(width, 900);
		await browser.open(server.url);
		await browser.waitFor(`document.querySelectorAll(".thread").length === 3`, 5000, `three threads at ${width}px`);
		await browser.evaluate(`document.getElementById("input").focus()`);
		await browser.insertText(`冒烟消息 ${width}`);
		await browser.press("Enter");
		await browser.waitFor(
			`document.getElementById("messages").innerText.includes("冒烟消息 ${width}")`,
			5000,
			`the sent message at ${width}px`,
		);
		assistants += 1;
		await browser.waitFor(
			`document.querySelectorAll(".msg:not(.user) .bubble").length >= ${assistants}`,
			5000,
			`the scripted reply at ${width}px`,
		);
	}

	assert.deepEqual(browser.consoleErrors(), [], "the page logged errors");
});

test("the phone layout is a drawer, closes with Escape and keeps 44px targets", { skip }, async (t) => {
	const server = await startTestServer();
	const browser = await Browser.start();
	t.after(async () => {
		await browser.close();
		await server.close();
	});
	await prepare(server.url);

	await browser.setViewport(390, 760);
	await browser.open(server.url);
	await browser.waitFor(`document.querySelectorAll(".thread").length === 3`, 5000, "three threads");
	await browser.waitFor(
		`Array.from(document.querySelector(".shell").getAnimations()).every((animation) => animation.playState !== "running")`,
		3000,
		"the entrance animation to finish",
	);

	const targets = await browser.evaluate<{ id: string; width: number; height: number }[]>(`(() => {
		const measure = (id, element) => {
			const rect = element.getBoundingClientRect();
			return { id, width: rect.width, height: rect.height };
		};
		return [
			measure("menu", document.getElementById("menu")),
			measure("upload", document.getElementById("upload")),
			measure("send", document.getElementById("send")),
			measure("thread", document.querySelector(".thread")),
			measure("new-chat", document.getElementById("new-chat")),
			measure("sidebar-toggle", document.getElementById("sidebar-toggle")),
			measure("search", document.querySelector(".search")),
		];
	})()`);
	for (const target of targets) {
		assert.ok(target.width >= 44, `${target.id} is ${target.width}px wide`);
		assert.ok(target.height >= 44, `${target.id} is ${target.height}px tall`);
	}

	await browser.evaluate(`document.getElementById("menu").click()`);
	await browser.waitFor(`document.getElementById("shell").classList.contains("nav-open")`, 2000, "the open drawer");
	await browser.evaluate(
		`Array.from(document.querySelectorAll(".thread")).find((element) => element.textContent.includes("运动")).click()`,
	);
	await browser.waitFor(
		`document.getElementById("chat-title").textContent.includes("运动")`,
		2000,
		"the sport thread",
	);
	await browser.waitFor(
		`!document.getElementById("shell").classList.contains("nav-open")`,
		2000,
		"the drawer to close on select",
	);

	await browser.evaluate(`document.getElementById("menu").click()`);
	await browser.waitFor(
		`document.getElementById("shell").classList.contains("nav-open")`,
		2000,
		"the reopened drawer",
	);
	await browser.press("Escape");
	await browser.waitFor(
		`!document.getElementById("shell").classList.contains("nav-open")`,
		2000,
		"Escape to close the drawer",
	);
	assert.deepEqual(browser.consoleErrors(), []);
});

test("keyboard focus reaches the controls and Enter sends without pressing another button", { skip }, async (t) => {
	const server = await startTestServer();
	const browser = await Browser.start();
	t.after(async () => {
		await browser.close();
		await server.close();
	});

	await browser.setViewport(1440, 900);
	await browser.open(server.url);
	await browser.waitFor(`document.querySelectorAll(".thread").length === 2`, 5000, "two threads");
	await browser.waitFor(
		`Array.from(document.querySelector(".shell").getAnimations()).every((animation) => animation.playState !== "running")`,
		3000,
		"the entrance animation to finish",
	);

	// Put text in the composer first so the send button is enabled and part of the tab order.
	await browser.evaluate(`document.getElementById("input").focus()`);
	await browser.insertText("键盘发送的消息");

	const stops: string[] = [];
	for (let index = 0; index < 12; index++) {
		await browser.press("Tab");
		const stop = await browser.evaluate<string>(`(() => {
			const active = document.activeElement;
			return active === null ? "" : active.id || active.className;
		})()`);
		stops.push(stop);
	}
	for (const required of ["search", "upload", "input", "send", "thread", "new-chat", "sidebar-toggle"]) {
		assert.ok(
			stops.some((stop) => stop.includes(required)),
			`Tab never reached ${required}: ${stops.join(", ")}`,
		);
	}

	// A keyboard-focused thread shows its focus ring.
	await browser.evaluate(`document.querySelector(".thread").focus()`);
	await browser.press("Tab");
	const ring = await browser.evaluate<{ outline: string; width: string }>(`(() => {
		const style = getComputedStyle(document.activeElement);
		return { outline: style.outlineStyle, width: style.outlineWidth };
	})()`);
	assert.equal(
		ring.outline,
		"solid",
		`no focus ring on ${await browser.evaluate("document.activeElement.className")}`,
	);
	assert.ok(parseFloat(ring.width) >= 1, `the focus ring is ${ring.width} wide`);

	await browser.evaluate(`document.getElementById("input").focus()`);
	await browser.press("Enter");
	await browser.waitFor(
		`document.getElementById("messages").innerText.includes("键盘发送的消息")`,
		5000,
		"Enter to send the typed message",
	);
	assert.deepEqual(browser.consoleErrors(), []);
});

test(
	"reduced motion disables entrance, message, progress and typing animations but keeps content",
	{ skip },
	async (t) => {
		const server = await startTestServer();
		const browser = await Browser.start();
		t.after(async () => {
			await browser.close();
			await server.close();
		});

		await browser.setViewport(1440, 900);
		await browser.setReducedMotion(true);
		await browser.open(server.url);
		await browser.waitFor(`document.querySelectorAll(".thread").length === 2`, 5000, "two threads");
		await browser.evaluate(
			`Array.from(document.querySelectorAll(".thread")).find((element) => element.textContent.includes("运动")).click()`,
		);
		await browser.waitFor(`document.querySelector(".progress i") !== null`, 5000, "the goal progress bar");

		const motion = await browser.evaluate<{
			app: string;
			message: string;
			progress: string;
			typing: string;
			content: string;
		}>(`(() => {
		const probe = document.createElement("span");
		probe.className = "typing-dots";
		probe.innerHTML = "<i></i>";
		document.getElementById("messages").append(probe);
		const typing = getComputedStyle(probe.querySelector("i")).animationDuration;
		probe.remove();
		return {
			app: getComputedStyle(document.querySelector(".shell")).animationDuration,
			message: getComputedStyle(document.querySelector(".msg")).animationDuration,
			progress: getComputedStyle(document.querySelector(".progress i")).transitionDuration,
			typing,
			content: document.getElementById("messages").innerText,
		};
	})()`);
		for (const [name, duration] of Object.entries({
			app: motion.app,
			message: motion.message,
			progress: motion.progress,
			typing: motion.typing,
		})) {
			assert.ok(parseFloat(duration) <= 0.01, `${name} still animates for ${duration}`);
		}
		assert.match(motion.content, /完成度|训练/);
		assert.deepEqual(browser.consoleErrors(), []);
	},
);
