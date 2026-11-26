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
		main = request("live", "completed", complete, 68_400);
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
		assert.equal(await browser.evaluate(`document.querySelector('.turn:last-child .reply-head .copy-btn')`), null);
		assert.equal(
			await browser.evaluate(`document.querySelector('.turn:last-child .reply-model').textContent`),
			"DeepSeek V4.1 Flash",
		);
		assert.equal(
			await browser.evaluate(`document.querySelector('.turn:last-child .reply-duration').textContent`),
			"用时 1 分 08 秒",
		);
		assert.equal(
			await browser.evaluate(`(() => {
				const turn = document.querySelector('.turn:last-child');
				return turn.querySelector('.reply-text').getBoundingClientRect().bottom <= turn.querySelector('.reply-footer > .copy-btn').getBoundingClientRect().top;
			})()`),
			true,
		);
		assert.equal(
			await browser.evaluate(`(() => {
				const turn = document.querySelector('.turn:last-child');
				return turn.querySelector('.reply-model').getBoundingClientRect().right <= turn.querySelector('.reply-duration').getBoundingClientRect().left;
			})()`),
			true,
		);
		assert.equal(
			await browser.evaluate(
				`getComputedStyle(document.querySelector('.turn:last-child .reply-footer > .copy-btn')).backgroundColor === getComputedStyle(document.querySelector('#conversation')).backgroundColor`,
			),
			true,
		);
		assert.deepEqual(
			await browser.evaluate(`[
				getComputedStyle(document.querySelector('.code-copy-btn')).minHeight,
				getComputedStyle(document.querySelector('.code-copy-btn')).borderTopWidth,
				getComputedStyle(document.querySelector('.reply-footer > .copy-btn')).minHeight,
				getComputedStyle(document.querySelector('.reply-footer > .copy-btn')).borderTopWidth,
			]`),
			["32px", "1px", "26px", "0px"],
		);
		await browser.setViewport(1280, 900);
		const [tables, codeScrolls, pageFits] = await layout();
		assert.equal(tables[0], false);
		assert.ok(codeScrolls && pageFits);
		await browser.waitFor(`document.querySelector('.thread-row[data-thread-id="side"]')`, 5000, "side thread entry");
		await browser.evaluate(`document.querySelector('.thread-row[data-thread-id="side"]').click()`);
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

test(
	"renders inline and block LaTeX math safely without breaking code, currency, or streaming drafts",
	{ skip: !CHROMIUM },
	async (t) => {
		const browser = await Browser.start();
		t.after(() => browser.close());
		let mainStream: ServerResponse | undefined;
		const mathReply = [
			"行内下标 $a_i + b_j = c_{i+j}$ 与括号公式 \\(\\frac{1}{2} + \\sqrt{x}\\)。",
			"价格保护：$10 和 $20，区间 $10-$20，转义 \\$100，代码 `$HOME`。",
			"$$\\begin{aligned}\nE &= mc^2 \\\\\n\\int_0^1 x^2 \\, dx &= \\frac{1}{3}\n\\end{aligned}$$",
			"\\[\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}\\]",
			"安全检查：$\\href{javascript:alert(1)}{click}$ 与未闭合 $x + y",
		].join("\n\n");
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
			if (path === "/api/notifications") {
				response
					.writeHead(200, { "Content-Type": "application/json" })
					.end('{"unreadTotal":0,"byThread":{},"items":[]}');
				return;
			}
			if (!path.endsWith("/events")) {
				response.writeHead(404).end();
				return;
			}
			response.writeHead(200, { "Content-Type": "text/event-stream" });
			if (path === "/api/threads/events") {
				event(response, "directory", [{ id: "main", title: "主会话", state: "active" }]);
			} else if (path === "/api/main/events") {
				mainStream = response;
				event(response, "snapshot", {
					requests: [request("math-1", "completed", mathReply)],
					draft: null,
				});
			}
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		t.after(() => {
			server.close();
			server.closeAllConnections();
		});
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

		// Verify a built KaTeX .woff2 font asset is served with font/woff2 MIME
		const html = await (await fetch(url)).text();
		const cssMatch = /\/assets\/([a-zA-Z0-9._-]+\.css)/.exec(html);
		assert(cssMatch, "index.html should reference a built CSS asset");
		const cssText = await (await fetch(`${url}/assets/${cssMatch[1]}`)).text();
		const fontMatch = /([a-zA-Z0-9._-]+\.woff2)/.exec(cssText);
		assert(fontMatch, "built CSS should reference KaTeX woff2 fonts");
		const fontRes = await fetch(`${url}/assets/${fontMatch[1]}`);
		assert.equal(fontRes.status, 200);
		assert.match(fontRes.headers.get("content-type") ?? "", /^font\/woff2/);

		await browser.setViewport(390, 844);
		await browser.open(url);
		await browser.waitFor(
			`document.querySelectorAll('.reply-markdown .katex').length >= 4`,
			5000,
			"KaTeX math nodes",
		);

		const stats = await browser.evaluate<{
			katexCount: number;
			blockCount: number;
			emCount: number;
			codeText: string;
			hasJsHref: boolean;
			fullText: string;
			vlistAppliedCount: number;
			blockClipping: boolean[];
			blockHeights: number[];
		}>(`(() => {
			const root = document.querySelector('.reply-markdown');
			const vlists = [...root.querySelectorAll('.katex .vlist')];
			const vlistAppliedCount = vlists.filter(el => parseFloat(getComputedStyle(el).height) > 0).length;
			const scrolls = [...root.querySelectorAll('.math-scroll')];
			const blockClipping = scrolls.map(el => el.scrollHeight > el.clientHeight + 2);
			const blockHeights = scrolls.map(el => Math.round(el.getBoundingClientRect().height));
			return {
				katexCount: root.querySelectorAll('.katex').length,
				blockCount: root.querySelectorAll('.math-scroll .katex-display').length,
				emCount: root.querySelectorAll('em').length,
				codeText: root.querySelector('code')?.textContent ?? '',
				hasJsHref: [...root.querySelectorAll('a')].some(a => a.getAttribute('href')?.startsWith('javascript:')),
				fullText: root.textContent ?? '',
				vlistAppliedCount,
				blockClipping,
				blockHeights,
			};
		})()`);

		// Subscripts a_i and b_j must not be turned into <em> tags
		assert.equal(stats.emCount, 0);
		// 2 inline ($...$ and \(...\)) + 2 block ($$...$$ and \[...\]) + 1 safe fallback/error katex for \href
		assert.ok(stats.katexCount >= 4);
		assert.equal(stats.blockCount, 2);
		// Inline KaTeX styles must not be stripped by CSP: .vlist elements have real computed height and blocks are not clipped
		assert.ok(stats.vlistAppliedCount >= 4, `expected KaTeX vlist styles to apply, got ${stats.vlistAppliedCount}`);
		assert.deepEqual(stats.blockClipping, [false, false]);
		assert.ok(
			stats.blockHeights.every((h) => h >= 40),
			`expected full block math heights >= 40px, got ${JSON.stringify(stats.blockHeights)}`,
		);
		// Code span `$HOME` stays literal code
		assert.equal(stats.codeText, "$HOME");
		// Currency & unclosed trailing math stay readable plain text
		assert.match(stats.fullText, /\$10 和 \$20/);
		assert.match(stats.fullText, /\$10-\$20/);
		assert.match(stats.fullText, /\$100/);
		assert.match(stats.fullText, /未闭合 \$x \+ y/);
		// Malicious javascript: href is blocked by trust: false
		assert.equal(stats.hasJsHref, false);
		assert.ok(mainStream);
		assert.deepEqual(browser.consoleErrors(), []);
	},
);

function request(id: string, status: string, text = "", durationMs = 1840) {
	return {
		requestId: id,
		receivedAt: Date.now(),
		status,
		...(status === "completed" ? { modelName: "DeepSeek V4.1 Flash", durationMs } : {}),
		user: { text: "## 用户消息仍为原文" },
		replies: text ? [{ id: `${id}-reply`, text }] : [],
	};
}

function event(response: ServerResponse, type: string, value: object) {
	response.write(`event: ${type}\ndata: ${JSON.stringify(value)}\n\n`);
}
