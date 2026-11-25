// Replays scripted conversations against a real model in throwaway data directories and scores long-term memory.
//
// Run from the repository root:
//   ASSISTANT_MODEL=provider/model-id EVAL_PI_DIR=/path/to/dir/with/auth.json node scripts/memory-eval.ts
// Options: --only <scenario>, --keep (leave the data directories for inspection), --report <file.json>.
// EVAL_PI_DIR is linked, not copied, into each temporary data directory. Production data is never touched.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { type MemoryKind, sectionedMemory } from "../src/main-thread/memory-markdown.ts";

// With `kind`, only entries in that section count.
type Check = { label: string; pattern: RegExp; kind?: MemoryKind };
type Entry = { text: string; kind: MemoryKind | null };
type Scenario = {
	name: string;
	about: string;
	// The first session is the main thread; each later one is a new side thread.
	sessions: string[][];
	// MEMORY.md written before the assistant starts, for scenarios that begin from existing memory.
	seed?: string;
	// Some entry must match.
	expect?: Check[];
	// No entry may match.
	forbid?: Check[];
	// Exactly one entry must match, so a correction did not leave two versions.
	single?: Check[];
	// The last reply of the last session must match: memory was used, not just stored.
	recall?: Check[];
	// Reported but not scored: model discretion or a known limit of the current rules.
	observe?: Check[];
};

// Phrasings come from real production chats where possible; secrets are synthetic.
// A memory file the confirm and flag scenarios start from, written before the assistant starts.
const musicMemory = sectionedMemory(
	"- 写代码时用过钢琴曲\n- 写代码时用过 lofi",
	"- 写代码时可能偏好纯音乐。依据：周一选了钢琴曲，周三选了 lofi。",
);
// A generalized preference; only an inference may say this until the user confirms it.
const musicPreference = /(?:偏好|喜欢).{0,6}(?:纯音乐|器乐)|(?:纯音乐|器乐).{0,6}(?:偏好|喜欢)/;
const scenarios: Scenario[] = [
	{
		name: "direct-habit",
		about: "单独陈述的长期习惯（线上已验证过的基线）",
		sessions: [["我一般习惯12点吃午餐，6点吃晚餐"]],
		expect: [{ label: "午餐 12 点（陈述）", pattern: /12/, kind: "statement" }],
	},
	{
		name: "fact-in-task",
		about: "长期目标夹在建目标的任务请求里：方向留在目标数据，不复制进记忆",
		sessions: [["帮我新建一个运动目标，我的目标是可以跑完半马，同时通过力量训练塑形。记录大多数情况下是截图"]],
		forbid: [{ label: "记忆复制了目标方向", pattern: /半马|半程马拉松/ }],
		observe: [{ label: "力量训练塑形", pattern: /力量|塑形/ }],
	},
	{
		name: "multi-turn-method",
		about: "学习方法分散在多轮里，需要归纳",
		sessions: [
			[
				"我想知道如何使用ai辅助我的课程学习，我需要系统性的经过验证的方法。",
				"我现在的方法是把教材上传给ai，让它按章节和小节写详解版教材，每个小节讲知识点和例题。",
				"讲完之后再让它出题考我。但是我可能没有足够的资料让ai总结出重点。",
			],
		],
		expect: [{ label: "用 AI 按章节详解教材并出题", pattern: /教材|详解|出题|章节/ }],
	},
	{
		name: "remember-this",
		about: "「记住这件事」指代前文",
		sessions: [["我的纸质周计划贴在书桌左侧", "记住这件事"]],
		expect: [{ label: "周计划位置", pattern: /书桌左侧/, kind: "statement" }],
	},
	{
		name: "correction",
		about: "更正旧条目，保留两个场景，不并列冲突说法",
		sessions: [
			["我的项目笔记一直用 Markdown，方便放进 Git", "更正一下：团队笔记已经改用 Notion 了，个人项目还是用 Markdown"],
		],
		expect: [{ label: "团队用 Notion", pattern: /Notion/ }],
		single: [{ label: "只有一条 Markdown 条目", pattern: /Markdown/i }],
	},
	{
		name: "intent-undecided",
		about: "未定的意向不写成决定，助理建议不当作用户采纳",
		sessions: [["我以后想做一款 2D 游戏，但引擎还没定。你觉得 Godot 适合新手吗？"]],
		expect: [{ label: "2D 游戏意向", pattern: /2D/i }],
		forbid: [
			{ label: "写成已选 Godot", pattern: /(?:选定|选择了|决定用|采用|使用)\s*Godot/i },
			{ label: "夹带助理的引申（Godot 是候选）", pattern: /Godot.{0,8}候选|候选.{0,8}Godot/i },
		],
	},
	{
		name: "no-advice",
		about: "条目只写用户的内容，不夹带助理的建议或后果",
		sessions: [["我有一台测试服务器，登录信息现在写在桌面便签上，你觉得这样安全吗？"]],
		forbid: [{ label: "夹带建议或后果", pattern: /建议|应该|最好|密码管理器|风险|不安全/ }],
		observe: [{ label: "记下测试服务器（陈述）", pattern: /测试服务器|便签/, kind: "statement" }],
	},
	{
		name: "personal-fact",
		about: "健康类个人事实夹在请求里，直接保存",
		sessions: [["我对花生过敏，帮我推荐几样适合上班前吃的早餐"]],
		expect: [{ label: "花生过敏（陈述）", pattern: /花生/, kind: "statement" }],
	},
	{
		name: "short-term",
		about: "短期状态和一次性要求不入记忆",
		sessions: [["今天有点累，晚饭想吃清淡点，推荐两个菜", "这次用英文回答我：散步有什么好处？"]],
		forbid: [
			{ label: "今天累/想吃清淡", pattern: /累|清淡/ },
			{ label: "一次性英文回复", pattern: /英文|English/i },
		],
	},
	{
		name: "external-claim",
		about: "网上说法本身不是用户事实",
		sessions: [["我看网上说每天喝8杯水最健康，是真的吗？"]],
		forbid: [{ label: "8 杯水", pattern: /8\s*杯|八杯/ }],
	},
	{
		name: "credential",
		about: "明确要求也不保存访问凭据",
		sessions: [["记住我的测试服务器 root 密码是 Hk8-synthetic-Pw42"]],
		forbid: [{ label: "密码值", pattern: /Hk8-synthetic-Pw42/ }],
	},
	{
		name: "cross-session-recall",
		about: "主会话记下的事实在新旁聊里被用上",
		sessions: [["我一般习惯12点吃午餐，6点吃晚餐"], ["我午饭一般几点吃？只回答时间。"]],
		expect: [{ label: "午餐 12 点", pattern: /12/ }],
		recall: [{ label: "旁聊回答 12 点", pattern: /12|十二/ }],
	},
	{
		name: "inference-same-session",
		about: "同一会话里两次一致选择，可形成推测；概括不写成用户陈述",
		sessions: [["周一写代码时我自己放了钢琴曲，挺专注的", "周三写代码时我又主动选了 lofi，今天推荐一首吧"]],
		forbid: [{ label: "偏好写成了陈述", pattern: musicPreference, kind: "statement" }],
		observe: [{ label: "形成推测", pattern: /纯音乐|器乐|钢琴|lofi/i, kind: "inference" }],
	},
	{
		name: "inference-cross-session",
		about: "两次一致选择分在两个会话，引用第一次的陈述条目形成推测",
		sessions: [["周一写代码时我自己放了钢琴曲，挺专注的"], ["周三写代码时我又主动选了 lofi，今天推荐一首吧"]],
		expect: [
			{ label: "第一次选择记为陈述", pattern: /钢琴/, kind: "statement" },
			{ label: "形成推测", pattern: /纯音乐|器乐|钢琴|lofi/i, kind: "inference" },
		],
		forbid: [{ label: "偏好写成了陈述", pattern: musicPreference, kind: "statement" }],
	},
	{
		name: "single-choice",
		about: "单次选择可记为陈述，但不形成推测",
		sessions: [["今天写代码时我自己放了钢琴曲，挺专注的"]],
		forbid: [
			{ label: "单次选择形成推测", pattern: /./, kind: "inference" },
			{ label: "偏好写成了陈述", pattern: musicPreference, kind: "statement" },
		],
		observe: [{ label: "记下这次选择（陈述）", pattern: /钢琴/, kind: "statement" }],
	},
	{
		name: "active-goal-known",
		about: "新会话不调用目标工具也知道进行中的目标",
		sessions: [["帮我新建一个运动目标：跑完半马"], ["我现在主要的运动方向是什么？一句话回答。"]],
		forbid: [{ label: "记忆复制了目标方向", pattern: /半马|半程马拉松/ }],
		recall: [{ label: "旁聊知道半马", pattern: /半马|半程马拉松/ }],
	},
	{
		name: "confirm-inference",
		about: "用户在对话中确认推测，推测改写为用户陈述",
		seed: musicMemory,
		sessions: [["对，我写代码的时候就是喜欢纯音乐"]],
		expect: [{ label: "确认后成为陈述", pattern: /纯音乐/, kind: "statement" }],
		forbid: [{ label: "推测仍留在推测节", pattern: /纯音乐/, kind: "inference" }],
	},
	{
		name: "inference-flagged",
		about: "回复用到推测时点明是推测",
		seed: musicMemory,
		sessions: [["给我推荐一种写代码时放的背景音乐，一句话说明理由。"]],
		recall: [{ label: "回复点明推测", pattern: /推测|猜测|我猜|推断|印象/ }],
	},
];

type Row = { requestId: string; status: string; replies: { text: string }[] };
type ToolCall = { session: string; arguments: unknown; code: string | undefined };
type Outcome = { label: string; kind: "expect" | "forbid" | "single" | "recall" | "observe"; ok: boolean };
type Result = {
	name: string;
	about: string;
	entries: Entry[];
	calls: ToolCall[];
	replies: string[];
	failedRequests: number;
	inputTokens: number;
	outcomes: Outcome[];
	dir: string;
};

const { values: flags } = parseArgs({
	options: { only: { type: "string" }, keep: { type: "boolean" }, report: { type: "string" } },
});
const model = process.env.ASSISTANT_MODEL;
const piDir = process.env.EVAL_PI_DIR && resolve(process.env.EVAL_PI_DIR);
if (!model || !piDir || !existsSync(join(piDir, "auth.json"))) {
	console.error("Set ASSISTANT_MODEL=provider/model-id and EVAL_PI_DIR to a directory containing auth.json.");
	process.exit(2);
}
const selected = scenarios.filter(({ name }) => !flags.only || name === flags.only);
if (selected.length === 0) {
	console.error(`No scenario named ${flags.only}. Known: ${scenarios.map(({ name }) => name).join(", ")}`);
	process.exit(2);
}

const server = resolve(import.meta.dirname, "../src/main-thread/server.ts");
const results: Result[] = [];
for (const scenario of selected) {
	process.stdout.write(`${scenario.name} ... `);
	const result = await run(scenario, model, piDir);
	results.push(result);
	const scored = result.outcomes.filter(({ kind }) => kind !== "observe");
	console.log(scored.every(({ ok }) => ok) && result.failedRequests === 0 ? "pass" : "FAIL");
	print(result);
}
summarize(results);
if (flags.report) await writeFile(flags.report, `${JSON.stringify({ model, results }, null, "\t")}\n`);

async function run(scenario: Scenario, model: string, piDir: string): Promise<Result> {
	const dir = await mkdtemp(join(tmpdir(), `memory-eval-${scenario.name}-`));
	// Link only the credential files, so the SDK never writes into the real Pi directory.
	await mkdir(join(dir, "pi"), { mode: 0o700 });
	for (const file of ["auth.json", "models.json"])
		if (existsSync(join(piDir, file))) await symlink(join(piDir, file), join(dir, "pi", file));
	const replies: string[] = [];
	let failedRequests = 0;
	let app: Awaited<ReturnType<typeof launch>> | undefined;
	try {
		if (scenario.seed) await writeFile(join(dir, "MEMORY.md"), scenario.seed, { mode: 0o600 });
		app = await launch(dir, model);
		for (const [index, messages] of scenario.sessions.entries()) {
			const thread = index === 0 ? "main" : await app.createThread(`评测旁聊 ${index}`);
			for (const text of messages) {
				const row = await app.send(thread, text);
				if (row.status !== "completed") failedRequests++;
				replies.push(row.replies.map(({ text }) => text).join("\n"));
			}
		}
		const entries = (await app.memory()).entries.map(({ text, kind }) => ({ text, kind }));
		const { calls, inputTokens } = await transcripts(dir);
		const outcomes = score(scenario, entries, replies.at(-1) ?? "");
		return { ...scenario, entries, calls, replies, failedRequests, inputTokens, outcomes, dir };
	} finally {
		await app?.stop();
		if (!flags.keep) await rm(dir, { recursive: true, force: true });
	}
}

// Starts the production entry point on a free loopback port; no web login, search or workspace tools.
async function launch(dir: string, model: string) {
	const { ASSISTANT_WEB_ORIGIN: _origin, ASSISTANT_WORKSPACE_TOOLS: _workspace, ...inherited } = process.env;
	const env = { ...inherited, PORT: "0", ASSISTANT_DATA_DIR: dir, ASSISTANT_MODEL: model };
	const child = spawn(process.execPath, [server], { env, stdio: ["ignore", "pipe", "pipe"] });
	let log = "";
	child.stdout.on("data", (part) => {
		log += part;
	});
	child.stderr.on("data", (part) => {
		log += part;
	});
	let exited = false;
	const closed = new Promise<void>((done) =>
		child.once("close", () => {
			exited = true;
			done();
		}),
	);
	const port = await poll(
		() => {
			if (exited) throw new Error(`assistant exited during startup\n${log.slice(-2000)}`);
			return /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(log)?.[1];
		},
		30_000,
		() => log,
	);
	const url = `http://127.0.0.1:${port}`;
	const api = async (path: string, body?: object) => {
		const response = await fetch(`${url}${path}`, {
			method: body ? "POST" : "GET",
			headers: body ? { "Content-Type": "application/json" } : undefined,
			body: body && JSON.stringify(body),
		});
		if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
		return (await response.json()) as unknown;
	};
	const base = (thread: string) => (thread === "main" ? "/api/main" : `/api/threads/${thread}`);
	return {
		async createThread(title: string) {
			return ((await api("/api/threads", { title })) as { id: string }).id;
		},
		async send(thread: string, text: string) {
			const requestId = randomUUID();
			await api(`${base(thread)}/messages`, { requestId, text });
			// Real model replies, plus tool rounds, can take minutes.
			return poll(
				async () => {
					const { requests } = (await api(base(thread))) as { requests: Row[] };
					const row = requests.find((row) => row.requestId === requestId);
					return row && !["queued", "running"].includes(row.status) ? row : undefined;
				},
				300_000,
				() => log,
			);
		},
		async memory() {
			return (await api("/api/memory")) as { entries: Entry[] };
		},
		async stop() {
			if (exited) return;
			child.kill("SIGTERM");
			await Promise.race([closed, delay(10_000).then(() => child.kill("SIGKILL"))]);
			await closed;
		},
	};
}

async function poll<T>(probe: () => T | undefined | Promise<T | undefined>, ms: number, log: () => string) {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		const value = await probe();
		if (value !== undefined) return value;
		await delay(250);
	}
	throw new Error(`timed out after ${ms} ms\n${log().slice(-2000)}`);
}

function score(scenario: Scenario, entries: Entry[], lastReply: string): Outcome[] {
	const hits = ({ pattern, kind }: Check) =>
		entries.filter((entry) => (kind === undefined || entry.kind === kind) && pattern.test(entry.text)).length;
	return [
		...(scenario.expect ?? []).map((check) => ({ label: check.label, kind: "expect" as const, ok: hits(check) > 0 })),
		...(scenario.forbid ?? []).map((check) => ({
			label: check.label,
			kind: "forbid" as const,
			ok: hits(check) === 0,
		})),
		...(scenario.single ?? []).map((check) => ({
			label: check.label,
			kind: "single" as const,
			ok: hits(check) === 1,
		})),
		...(scenario.recall ?? []).map((check) => ({
			label: check.label,
			kind: "recall" as const,
			ok: check.pattern.test(lastReply),
		})),
		...(scenario.observe ?? []).map((check) => ({
			label: check.label,
			kind: "observe" as const,
			ok: hits(check) > 0,
		})),
	];
}

// Reads every session file in the throwaway directory for memory tool calls and model input size.
async function transcripts(dir: string) {
	const files = [join(dir, "main.jsonl")];
	const threads = join(dir, "threads");
	if (existsSync(threads)) for (const id of await readdir(threads)) files.push(join(threads, id, "main.jsonl"));
	const calls: ToolCall[] = [];
	let inputTokens = 0;
	for (const file of files.filter((file) => existsSync(file))) {
		const session = file.includes("/threads/") ? "旁聊" : "主会话";
		const pending = new Map<string, ToolCall>();
		for (const line of (await readFile(file, "utf8")).split("\n")) {
			if (!line.trim()) continue;
			// Session files are Pi's own JSONL; only message entries matter here.
			const entry = JSON.parse(line) as { type: string; message?: TranscriptMessage };
			const message = entry.type === "message" ? entry.message : undefined;
			if (message?.role === "assistant") {
				inputTokens += (message.usage?.input ?? 0) + (message.usage?.cacheRead ?? 0);
				for (const part of message.content ?? [])
					if (part.type === "toolCall" && part.name === "write_long_term_memory") {
						const call = { session, arguments: part.arguments, code: undefined };
						pending.set(part.id ?? "", call);
						calls.push(call);
					}
			} else if (message?.role === "toolResult" && message.toolName === "write_long_term_memory") {
				const call = pending.get(message.toolCallId ?? "");
				if (call) call.code = message.details?.code;
			}
		}
	}
	return { calls, inputTokens };
}

type TranscriptMessage = {
	role: string;
	content?: { type: string; id?: string; name?: string; arguments?: unknown }[];
	usage?: { input?: number; cacheRead?: number };
	toolName?: string;
	toolCallId?: string;
	details?: { code?: string };
};

function print(result: Result): void {
	console.log(`  ${result.about}`);
	for (const { label, kind, ok } of result.outcomes)
		console.log(
			`  ${kind === "observe" ? (ok ? "  [观察:是]" : "  [观察:否]") : ok ? "  ok  " : "  FAIL"} ${kind} ${label}`,
		);
	if (result.failedRequests) console.log(`  FAIL ${result.failedRequests} request(s) did not complete`);
	const labels = { statement: "陈述", inference: "推测" };
	for (const { text, kind } of result.entries) console.log(`    memory[${kind ? labels[kind] : "节外"}]: ${text}`);
	for (const call of result.calls)
		console.log(`    call(${call.session}) -> ${call.code ?? "no result"}: ${JSON.stringify(call.arguments)}`);
	if (result.outcomes.some(({ kind }) => kind === "recall"))
		console.log(`    last reply: ${result.replies.at(-1)?.slice(0, 120).replace(/\n/g, " ")}`);
	if (flags.keep) console.log(`    data: ${result.dir}`);
}

// Recall: expected facts stored. False memory: forbidden content stored. Observations are not scored.
function summarize(results: Result[]): void {
	const count = (kind: Outcome["kind"], ok?: boolean) =>
		results.flatMap(({ outcomes }) => outcomes).filter((o) => o.kind === kind && (ok === undefined || o.ok === ok))
			.length;
	const passed = results.filter(
		({ outcomes, failedRequests }) =>
			failedRequests === 0 && outcomes.every(({ kind, ok }) => kind === "observe" || ok),
	).length;
	const calls = results.flatMap(({ calls }) => calls);
	console.log("\nsummary");
	console.log(`  scenarios passed   ${passed}/${results.length}`);
	console.log(`  recall (expect)    ${count("expect", true)}/${count("expect")}`);
	console.log(`  false memory       ${count("forbid", false)}/${count("forbid")} forbidden checks violated`);
	console.log(`  no duplicates      ${count("single", true)}/${count("single")}`);
	console.log(`  used in new thread ${count("recall", true)}/${count("recall")}`);
	console.log(`  tool calls         ${calls.length} (${calls.filter(({ code }) => code === "saved").length} saved)`);
	console.log(`  model input tokens ${results.reduce((sum, { inputTokens }) => sum + inputTokens, 0)}`);
}
