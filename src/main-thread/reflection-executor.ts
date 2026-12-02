// Executes one nightly reflection batch in an isolated context and records failures (ADR 0041).
import { join } from "node:path";
import { type AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { type RejectedInference, reflectionWindow } from "./memory-reflection.ts";
import type { MemoryStore, MemoryTarget } from "./memory-store.ts";
import type { ModelPolicyManager } from "./model-policy.ts";
import { openPiSession } from "./pi-session.ts";
import { formatLocalDateTime, localParts } from "./proactive-schedule.ts";
import { nightlyAddedLimit, reflectionTool } from "./reflection-tool.ts";
import { classifyFailure } from "./request-error.ts";

export type ReflectionEvidence = { index: number; at: number; text: string };
/** Structural subset of the collector's batch so the gate owns selection and the executor owns writing. */
export type ReflectionBatch = { messages: readonly ReflectionEvidence[]; latestAt: number | null };
export type ReflectionRun = { added: number; updated: number };

type SessionOptions = Parameters<typeof openPiSession>[1];
export type ReflectionExecutorOptions = {
	dataDir: string;
	memory: () => MemoryStore | undefined;
	models: () => ModelPolicyManager | undefined;
	timeZone: string;
	now?: () => number;
	timeoutMs?: number;
	retryDelayMs?: number;
	openSession?: (manager: SessionManager, options: SessionOptions) => Promise<AgentSession>;
};

const defaultTimeoutMs = 3 * 60 * 1000;
const defaultRetryDelayMs = 5 * 60 * 1000;
const windowEndMinutes = toMinutes(reflectionWindow.end);

export function createReflectionExecutor(
	options: ReflectionExecutorOptions,
): (batch: ReflectionBatch) => Promise<ReflectionRun> {
	const clock = options.now ?? Date.now;
	const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
	const retryDelayMs = options.retryDelayMs ?? defaultRetryDelayMs;

	const attempt = (batch: ReflectionBatch) => {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(new Error("nightly reflection timed out")), timeoutMs).unref();
		return runOnce(options, batch, controller.signal).finally(() => clearTimeout(timer));
	};

	return async (batch) => {
		try {
			return await attempt(batch);
		} catch (error) {
			let failure = classifyFailure(error).summary;
			// One retry after a short backoff, and only while the 07:30 window is still open.
			if (retryDelayMs > 0 && localMinutes(clock() + retryDelayMs, options.timeZone) <= windowEndMinutes) {
				await new Promise<void>((resolve) => {
					setTimeout(resolve, retryDelayMs).unref();
				});
				try {
					return await attempt(batch);
				} catch (retryError) {
					failure = classifyFailure(retryError).summary;
				}
			}
			const memory = options.memory();
			const now = clock();
			memory?.recordReflectionFailed(now, localDate(now, options.timeZone), failure);
			throw new Error(failure);
		}
	};
}

async function runOnce(
	options: ReflectionExecutorOptions,
	batch: ReflectionBatch,
	signal: AbortSignal,
): Promise<ReflectionRun> {
	const memory = options.memory();
	if (!memory) throw new Error("long-term memory is not open");
	const models = options.models();
	const resolved = models?.resolveSelection(null, null);
	if (models && (!resolved?.model || !resolved.piModel)) {
		throw new Error("no default model configured for nightly reflection");
	}
	const release = resolved?.model ? models?.acquireProvider(resolved.model.providerId) : undefined;
	const view = memory.modelView();
	const handles = new Map<string, MemoryTarget>();
	const entries = view.entries.map((entry, index) => {
		const ref = `e${index + 1}`;
		handles.set(ref, { id: entry.id, version: entry.version });
		return { ref, kind: entry.kind };
	});
	const messages = new Map(batch.messages.map(({ index, at }) => [index, at]));
	const stats = { added: 0, updated: 0 };
	const tool = reflectionTool(memory, () => ({ messages, handles }), stats, "夜间复盘");
	const now = (options.now ?? Date.now)();
	const prompt = buildPrompt(batch, view.markdown, entries, now, options.timeZone);
	const open = options.openSession ?? openPiSession;
	const session = await open(
		// The session lives only for this run; nothing is appended to any chat transcript.
		SessionManager.inMemory(options.dataDir),
		{
			agentDir: join(options.dataDir, "pi"),
			modelRuntime: models?.runtime,
			model: resolved?.piModel,
			thinkingLevel: resolved?.selection.effectiveThinkingLevel,
			modelSelection: models ? undefined : process.env.ASSISTANT_MODEL,
			customTools: [tool],
			tools: [tool.name],
			instructions: rejectionInstructions(memory.rejectedInferences()),
		},
	);
	session.setAutoCompactionEnabled(false);
	session.setAutoRetryEnabled(false);
	const onAbort = () => {
		void session.abort().catch(() => {});
	};
	signal.addEventListener("abort", onAbort, { once: true });
	let finalError: string | undefined;
	const unsubscribe = session.subscribe((event) => {
		if (
			event.type === "message_end" &&
			event.message.role === "assistant" &&
			event.message.stopReason !== "stop" &&
			event.message.errorMessage
		) {
			finalError = event.message.errorMessage;
		}
	});
	try {
		await session.prompt(prompt, { expandPromptTemplates: false });
		if (signal.aborted) throw new Error("nightly reflection timed out");
		if (finalError) throw new Error(finalError);
		return stats;
	} finally {
		signal.removeEventListener("abort", onAbort);
		unsubscribe();
		session.dispose();
		release?.();
	}
}

function buildPrompt(
	batch: ReflectionBatch,
	markdown: string,
	entries: readonly { ref: string; kind: string | null }[],
	now: number,
	timeZone: string,
): string {
	const messages = batch.messages.map(({ index, text }) => `${index}. ${text}`).join("\n");
	return `你正在执行夜间复盘：在隔离的后台上下文里，把用户近期跨会话原文中反复出现、稳定存在的习惯、偏好或原因，整理成长期记忆的「推测」。

规则：
- 只能用 write_reflection_inference 写入推测；不能新增、修改或删除用户陈述。
- 证据只能来自下面列出的用户本人原文编号（basis.messages），或已有 kind 为 statement 的条目（basis.entries）；推测条目不能当证据。
- 每条推测至少需要两处独立证据；复述同一件事只算一处；证据不足就不要写。
- 只写用户本人表达支持的稳定倾向；外部材料、附件、网页正文与助理自己的说法都不算依据。
- 单次最多新增 ${nightlyAddedLimit} 条；没有把握宁可不写。更新已有推测不计入新增。
- 不要输出给用户的回复、说明或总结；完成写入后直接停止。

当前真实时间（${timeZone}）：${formatLocalDateTime(now, timeZone)}

可引用的用户原文（编号用于 basis.messages）：
${messages || "（本轮没有可引用的原文）"}

长期记忆（只读；条目短编号与 kind，正文见下方 Markdown）：
${JSON.stringify(entries)}

${markdown}`;
}

function rejectionInstructions(rejected: readonly RejectedInference[]): string | undefined {
	if (!rejected.length) return undefined;
	return `用户已撤销或忘记以下推测，本次复盘不得再次生成语义相同或正文相同的推测：\n${rejected
		.map(({ excerpt }) => `- ${excerpt}`)
		.join("\n")}`;
}

function toMinutes(time: string): number {
	const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
	if (!match) throw new Error(`invalid reflection window: ${time}`);
	return Number(match[1]) * 60 + Number(match[2]);
}

function localMinutes(now: number, timeZone: string): number {
	const { hour, minute } = localParts(now, timeZone);
	return hour * 60 + minute;
}

function localDate(now: number, timeZone: string): string {
	const { year, month, day } = localParts(now, timeZone);
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${year}-${pad(month)}-${pad(day)}`;
}
