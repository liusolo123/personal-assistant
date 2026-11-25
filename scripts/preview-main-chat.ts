// Runs the actual web client and HTTP routes with temporary data and a local scripted model.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { listenMainThread } from "../src/main-thread/http.ts";
import { openPiSession } from "../src/main-thread/pi-session.ts";
import { ThreadDirectory } from "../src/main-thread/thread-directory.ts";
import { messageText } from "../src/main-thread/transcript.ts";

const examples = new Map([
	[
		"这周只有三个晚上有空。帮我安排阅读、跑步和复盘，别排得太满。",
		`## 三个晚上，每次只做一件事

| 时间 | 安排 | 用时 | 完成标准 |
| :--- | :--- | ---: | :--- |
| 周二晚 | 阅读 | 30 分钟 | 留下一句想再读的话 |
| 周四晚 | 轻松跑 | 25 分钟 | 全程保持能说完整句子的速度 |
| 周日晚 | 复盘 | 15 分钟 | 只定一件下周要调整的事 |

> 哪天没空就跳过，不必在周日补齐。`,
	],
	[
		"周四可能下雨，给我一个备选吧。",
		"下雨就换成室内快走 25 分钟，或者跑步机慢跑，时间不变。\n\n如果那天已经很累，散步 10 分钟就够了。一次缩短不影响整周的安排，也不用在周日补跑。",
	],
	[
		"阅读结束后，我只想记一句话。要写什么？",
		"记下最想在下次读书时继续追问的一件事。可以写成：『作者认为休息能提高判断力。在我的工作里，什么值得等一晚再决定？』",
	],
	[
		"把周末的复盘拆成三个问题。",
		`### 周末复盘

1. 这周哪件事**值得继续做**？
2. 哪件事比预想更费力？
3. 下周只调整一件事，会是什么？

可以用一行记录答案：

\`\`\`text
继续做：________    减少做：________    下周只调整：________
\`\`\``,
	],
	["这周运动先关注什么？", "先看训练是否持续，再看速度。轻松跑结束后记下用时和主观感受即可。"],
	["整理一下旧的阅读记录。", "已把待重读的章节和做过的笔记分开。下次可以从第二章的结尾续读。"],
]);

const dataDir = await mkdtemp(join(tmpdir(), "assistant-preview-"));
try {
	const directory = await ThreadDirectory.open({
		dataDir,
		onFatal: console.error,
		async openSession(manager, _id, tool, history, memory, goals) {
			const faux = fauxProvider({ tokensPerSecond: 0 });
			const runtime = await ModelRuntime.create({
				credentials: new InMemoryCredentialStore(),
				modelsPath: null,
				modelsStorePath: join(manager.getCwd(), "model-cache.json"),
				refreshOnCreate: false,
			});
			runtime.registerNativeProvider(faux.provider);
			faux.appendResponses(
				Array.from({ length: 100 }, () => ({ messages }) => {
					const last = messages.at(-1);
					const text = last?.role === "user" ? messageText(last.content) : "";
					const continuation = /^延续到旁聊：(.+)$/.exec(text);
					if (continuation) {
						return fauxAssistantMessage(
							fauxToolCall(tool.name, { title: continuation[1], summary: "从本地演示会话延续。" }),
						);
					}
					return fauxAssistantMessage(
						examples.get(text) ?? (text ? `本地演示已收到：${text}` : "本地演示已收到。"),
					);
				}),
			);
			const tools = [tool, history.tool, memory.tool, ...goals.tools];
			return openPiSession(manager, {
				model: faux.getModel(),
				modelRuntime: runtime,
				customTools: tools,
				tools: tools.map(({ name }) => name),
				extensions: [history.extension, memory.extension, goals.extension],
			});
		},
	});
	try {
		const server = await listenMainThread(directory, 0);
		try {
			directory.resume();
			const address = server.address();
			if (!address || typeof address === "string") throw new Error("Preview has no TCP address");
			const url = `http://127.0.0.1:${address.port}`;
			await seed(url);
			console.log(`本地预览（示例数据，不连接 VPS 或真实模型）：${url}`);
			await new Promise<void>((resolve) => {
				const stop = () => {
					process.off("SIGINT", stop);
					process.off("SIGTERM", stop);
					resolve();
				};
				process.on("SIGINT", stop);
				process.on("SIGTERM", stop);
			});
		} finally {
			server.close();
			server.closeAllConnections();
		}
	} finally {
		await directory.close();
	}
} finally {
	await rm(dataDir, { recursive: true, force: true });
}

async function seed(url: string) {
	const [study, sport, old] = await Promise.all([
		createThread(url, "学习"),
		createThread(url, "运动"),
		createThread(url, "旧读书计划"),
	]);
	for (const [index, text] of [...examples.keys()].entries()) {
		const path = ["/api/main", "/api/main", study, "/api/main", sport, old][index];
		const requestId = `preview-${index}`;
		await post(url, `${path}/messages`, { requestId, text });
		const deadline = Date.now() + 8000;
		for (;;) {
			const response = await fetch(`${url}${path}`, { signal: AbortSignal.timeout(2000) });
			const { requests } = (await response.json()) as { requests: { requestId: string; status: string }[] };
			const status = requests.find((request) => request.requestId === requestId)?.status;
			if (status === "completed") break;
			if (status === "failed" || Date.now() >= deadline)
				throw new Error(`Preview reply did not complete: ${requestId}`);
			await delay(30);
		}
	}
	await post(url, `${old}/archive`, {});
}

async function createThread(url: string, title: string): Promise<string> {
	const { id } = (await (await post(url, "/api/threads", { title })).json()) as { id: string };
	return `/api/threads/${id}`;
}

async function post(url: string, path: string, body: object) {
	const response = await fetch(`${url}${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(3000),
	});
	if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
	return response;
}
