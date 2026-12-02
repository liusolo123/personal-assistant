// Gives the nightly reflection model one restricted writer for inferences (ADR 0041).
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { InferenceWrite, MemoryOperation, MemoryStore, MemoryTarget } from "./memory-store.ts";

export const reflectionToolName = "write_reflection_inference";
export const nightlyAddedLimit = 5;

/** Short entry handles and numbered messages the reflection prompt is allowed to cite. */
export type ReflectionView = {
	messages: ReadonlyMap<number, number>;
	handles: ReadonlyMap<string, MemoryTarget>;
};
export type ReflectionToolStats = { added: number; updated: number };

const ref = Type.String({ minLength: 1, maxLength: 32, description: "本轮 entries 中的短编号，例如 e1" });
const parameters = Type.Object(
	{
		operation: Type.Union([
			Type.Object({ kind: Type.Literal("add") }, { additionalProperties: false }),
			Type.Object({ kind: Type.Literal("update"), ref }, { additionalProperties: false }),
		]),
		text: Type.String({
			minLength: 1,
			maxLength: 2000,
			description: "单条推测正文，不含外层 Markdown 列表标记；写清场景与倾向。",
		}),
		basis: Type.Object(
			{
				messages: Type.Array(Type.Integer({ minimum: 1 }), {
					uniqueItems: true,
					maxItems: 20,
					description: "作为证据的用户消息编号，例如 [1, 4]；不要填原文。",
				}),
				entries: Type.Array(ref, {
					uniqueItems: true,
					maxItems: 20,
					description: '作为补充证据的用户陈述条目短编号，例如 ["e1"]；不能引用推测条目。',
				}),
			},
			{ additionalProperties: false },
		),
	},
	{ additionalProperties: false },
);

const receipts = {
	saved: "已写入推测。",
	unchanged: "已有相同推测，无需重复写入。",
	conflict: "目标推测已变化，未写入。看下一次请求中的最新清单，不要原样重试。",
	old_evidence: "证据早于最近一次忘记的时间界线，未写入。",
	credential: "访问凭据不能进入长期记忆。不要回显凭据。",
	invalid: "正文不是单条有效记忆或修改会影响相邻条目，未写入。",
	ambiguous: "有多条正文相同的记忆，不能确定更新哪条，未写入。",
	existing_inference: "清单中已有相同正文的条目，未重复写入。",
	inference_evidence: "推测条目不能作为证据，只能引用用户消息或用户陈述条目，未写入。",
	insufficient_evidence: "证据不足，未写入。每条推测至少需要两处独立证据（不同用户消息或已有用户陈述）。",
	needs_review: "长期记忆需要整理，已暂停新增推测。",
	not_inference: "只能新增或更新推测，用户陈述不可修改，未写入。",
	rejected: "这条推测已被用户撤销或忘记，不能再次生成，未写入。",
	quota_exhausted: `本次复盘最多新增 ${nightlyAddedLimit} 条推测，已到上限，未写入。`,
	not_seen: "没有找到本次请求中提供的消息或条目编号，未写入。",
	unavailable: "复盘上下文不可用，未写入。",
	unconfirmed: "写入结果未确认。不要报告成功，也不要原样重试。",
} satisfies Record<InferenceWrite | "quota_exhausted" | "not_seen" | "unavailable" | "unconfirmed", string>;

export function reflectionTool(
	store: MemoryStore,
	view: () => ReflectionView | undefined,
	stats: ReflectionToolStats,
	source: string,
) {
	return defineTool({
		name: reflectionToolName,
		label: "写入推测",
		promptSnippet: "夜间复盘时把有跨会话证据的稳定倾向写成长期记忆「推测」。",
		description: `夜间复盘唯一的写入工具。只允许新增推测，或更新已有推测；绝不能新增、修改、删除用户陈述。每条推测必须引用至少两处独立证据：不同用户消息（basis.messages 填本轮消息编号）或已有用户陈述条目（basis.entries 填短编号，如 ["e1"]）。推测条目本身不能当证据；复述同一件事不算独立证据。只写用户本人表达中反复出现的稳定倾向、习惯或原因，不写助理的建议、外部材料内容或一次性状态。先看清单，语义相同不重复新增；同一倾向有新证据时用 update 引用该推测的短编号。单次最多新增 ${nightlyAddedLimit} 条，宁缺毋滥；没有把握就什么都不写。`,
		parameters,
		executionMode: "sequential",
		async execute(_id, { operation, text, basis }, signal) {
			const current = view();
			if (!current || signal?.aborted) return receipt("unavailable");
			const value = text.trim();
			if (!value || !value.isWellFormed() || /[\r\n\0]/.test(value)) return receipt("invalid");
			let resolved: MemoryOperation;
			if (operation.kind === "update") {
				const target = current.handles.get(operation.ref);
				if (!target) return receipt("not_seen");
				resolved = { kind: "update", ...target };
			} else {
				if (stats.added >= nightlyAddedLimit) return receipt("quota_exhausted");
				resolved = { kind: "add" };
			}
			const messages = basis.messages.map((index) => current.messages.get(index));
			const entries = basis.entries.map((handle) => current.handles.get(handle));
			if (!messages.every((at) => at !== undefined) || !entries.every((entry) => entry !== undefined))
				return receipt("not_seen");
			try {
				const outcome = store.applyInference(
					resolved,
					value,
					{
						kind: "automatic",
						messages,
						entries: [...new Map(entries.map((entry) => [entry.id, entry])).values()],
					},
					source,
				);
				if (outcome === "saved") {
					if (resolved.kind === "update") stats.updated++;
					else stats.added++;
				}
				return receipt(outcome);
			} catch (error) {
				console.error("assistant: nightly memory write could not be confirmed", error);
				return receipt("unconfirmed");
			}
		},
	});
}

function receipt(code: keyof typeof receipts) {
	const details = { code, message: receipts[code] };
	return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
}
