// Exercises Markdown rendering across live events, reconnects, and stored replies in Chromium.
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { serveChat } from "../src/main-thread/web.ts";
import { Browser, CHROMIUM } from "./browser-support.ts";

const heading = "## 训练安排\n\n";
const columns = "| 项目 | 时间 | 用时 | 完成标准 | 备注 |\n";
const rows = "| --- | --- | ---: | --- | --- |\n| **跑步** | 周四 | 25 分钟 | 轻松 | 可调整 |\n\n";
const rest = [
	"1. 第一项\n   - 嵌套内容\n2. 第二项",
	"> 先保证睡眠。",
	"使用 `记录`，并阅读 [参考资料](https://example.org/guide)。",
	"`<tag>` [不可点击](javascript:void%280%29) <b>原样显示</b> ![图片说明](https://example.org/image.png)",
	`\`\`\`text\n${"这是一条不应被换行的代码示例。".repeat(10)}\n\`\`\``,
	"| 一 | 二 | 三 | 四 | 五 | 六 | 七 | 八 |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n| 甲 | 乙 | 丙 | 丁 | 戊 | 己 | 庚 | 辛 |",
].join("\n\n");
const complete = heading + columns + rows + rest;

test(
	"renders assistant Markdown during streaming and keeps the completed preview on reload",
	{ skip: !CHROMIUM },
	async (t) => {
		const browser = await Browser.start();
		t.after(() => browser.close());
		const streams = new Map<string, ServerResponse>();
		const history = Array.from({ length: 8 }, (_, i) =>
			request(`history-${i}`, "completed", `之前的第 ${i + 1} 条回复`),
		);
		let main = request("live", "running");
		let draft = "";
		const server = createServer((req, response) => {
			const path = req.url ?? "";
			if (serveChat(path, response)) return;
			if (path === "/auth/session") {
				response.writeHead(204).end();
				return;
			}
			if (path.startsWith("/api/goals/proposals")) {
				response.writeHead(200, { "Content-Type": "application/json" }).end("[]");
				return;
			}
			if (!path.endsWith("/events")) {
				response.writeHead(404).end();
				return;
			}
			response.writeHead(200, { "Content-Type": "text/event-stream" });
			streams.set(path, response);
			if (path === "/api/threads/events") {
				event(response, "directory", [
					{ id: "main", title: "主会话", state: "active" },
					{ id: "side", title: "旁聊", state: "active" },
				]);
			} else if (path === "/api/main/events") {
				event(response, "snapshot", {
					requests: [...history, main],
					draft: draft ? { requestId: "live", text: draft } : null,
				});
			} else {
				event(response, "snapshot", { requests: [request("side", "completed", "## 旁聊标题")] });
			}
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		t.after(() => {
			server.close();
			server.closeAllConnections();
		});
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const mainStream = () => {
			const stream = streams.get("/api/main/events");
			assert(stream);
			return stream;
		};
		const delta = (text: string) => {
			draft += text;
			event(mainStream(), "delta", { requestId: "live", text });
		};
		const layout = () =>
			browser.evaluate<[boolean[], boolean, boolean]>(`[
		[...document.querySelectorAll('.markdown-scroll:has(table)')].map(table => table.scrollWidth > table.clientWidth),
		document.querySelector('.markdown-scroll:has(pre)').scrollWidth > document.querySelector('.markdown-scroll:has(pre)').clientWidth,
		document.documentElement.scrollWidth === innerWidth && conversation.scrollWidth === conversation.clientWidth,
	]`);
		await browser.setViewport(390, 844);
		await browser.open(url);
		await browser.waitFor(`document.querySelector('[data-status="running"]')`, 5000, "running turn");
		event(mainStream(), "activity", { requestId: "live", label: "正在搜索网页" });
		await browser.waitFor(
			`document.querySelector('.reply-activity')?.textContent.includes('正在搜索网页')`,
			5000,
			"tool activity indicator",
		);
		delta(heading);
		delta(columns);
		await browser.waitFor(`document.querySelector('.reply-markdown h2')`, 5000, "streamed heading before the table");
		assert.equal(await browser.evaluate(`Boolean(document.querySelector('.reply-activity'))`), false);
		assert.equal(await browser.evaluate(`Boolean(document.querySelector('.reply-markdown table'))`), false);
		assert.equal(await browser.evaluate(`document.querySelector('.user .copy').textContent`), "## 用户消息仍为原文");
		assert.equal(await browser.evaluate(`document.querySelector('.user h2')`), null);
		await browser.evaluate(`conversation.scrollTop = 0`);
		const firstStream = mainStream();
		draft += rows;
		firstStream.end();
		await browser.waitFor(
			`document.querySelector('.reply-markdown table td strong')`,
			7000,
			"table recovered from reconnect snapshot",
		);
		assert.notEqual(mainStream(), firstStream);
		assert.equal(await browser.evaluate(`conversation.scrollTop`), 0);
		delta(rest);
		await browser.waitFor(`document.querySelector('.reply-markdown pre')`, 5000, "streamed code block");
		assert.equal(await browser.evaluate(`document.querySelector('.code-block-lang')?.textContent`), "text");
		assert.equal(await browser.evaluate(`conversation.scrollTop`), 0);
		assert.deepEqual(await layout(), [[false, true], true, true]);
		assert.equal(
			await browser.evaluate(`document.querySelector('.reply-markdown ol li ul').textContent.trim()`),
			"嵌套内容",
		);
		assert.equal(
			await browser.evaluate(`document.querySelector('.reply-markdown blockquote').innerText.trim()`),
			"先保证睡眠。",
		);
		const links = await browser.evaluate<string[]>(
			`[...document.querySelectorAll('.reply-markdown a')].map(a => a.href)`,
		);
		assert.deepEqual(links, ["https://example.org/guide"]);
		assert.equal(await browser.evaluate(`document.querySelector('.reply-markdown b, .reply-markdown img')`), null);
		assert.match(
			await browser.evaluate<string>(`document.querySelector('.turn:last-child .reply-markdown').textContent`),
			/<b>原样显示<\/b>/,
		);
		const liveHtml = await browser.evaluate(`document.querySelector('.turn:last-child .reply-markdown').innerHTML`);
		delta("尚未提交的草稿");
		main = request("live", "completed", complete);
		draft = "";
		event(mainStream(), "request", main);
		await browser.waitFor(
			`document.querySelector('.turn:last-child [data-status="completed"]')`,
			5000,
			"finished turn",
		);
		assert.equal(
			await browser.evaluate(`document.querySelector('.turn:last-child .reply-markdown').innerHTML`),
			liveHtml,
		);
		await browser.open(url);
		await browser.waitFor(
			`document.querySelector('.turn:last-child .reply-markdown pre')`,
			5000,
			"stored formatted reply after reload",
		);
		assert.equal(
			await browser.evaluate(`document.querySelector('.turn:last-child .reply-markdown').innerHTML`),
			liveHtml,
		);
		await browser.setViewport(1280, 900);
		const [tables, codeScrolls, pageFits] = await layout();
		assert.equal(tables[0], false);
		assert.ok(codeScrolls && pageFits);
		await browser.waitFor(`document.querySelector('[data-thread-id="side"]')`, 5000, "side thread entry");
		await browser.evaluate(`document.querySelector('[data-thread-id="side"]').click()`);
		await browser.waitFor(
			`document.querySelector('.reply-markdown h2')?.textContent === '旁聊标题'`,
			5000,
			"formatted side-thread reply",
		);
		await browser.evaluate(`document.querySelector('#theme-toggle').click()`);
		assert.equal(await browser.evaluate(`document.documentElement.dataset.theme`), "light");
		await browser.evaluate(`document.querySelector('#theme-toggle').click()`);
		assert.equal(await browser.evaluate(`document.documentElement.dataset.theme`), "dark");
		await browser.evaluate(`document.querySelector('#theme-toggle').click()`);
		assert.equal(await browser.evaluate(`document.documentElement.dataset.theme`), undefined);
		assert.deepEqual(browser.consoleErrors(), []);
	},
);

function request(id: string, status: string, text = "") {
	return {
		requestId: id,
		receivedAt: Date.now(),
		status,
		user: { text: "## 用户消息仍为原文" },
		replies: text ? [{ id: `${id}-reply`, text }] : [],
	};
}

function event(response: ServerResponse, type: string, value: object) {
	response.write(`event: ${type}\ndata: ${JSON.stringify(value)}\n\n`);
}
