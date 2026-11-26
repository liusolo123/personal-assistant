// Gives the ordinary conversation model an entry-level memory writer and durable receipts.
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { memoryContext } from "./memory-context.ts";
import type { MemoryBasis, MemoryOperation, MemoryStore, MemoryTarget } from "./memory-store.ts";

const ref = Type.String({ minLength: 1, maxLength: 32, description: "本轮 entries 中的短编号，例如 e1" });
const parameters = Type.Object(
	{
		operation: Type.Union([
			Type.Object({ kind: Type.Literal("add") }, { additionalProperties: false }),
			Type.Object({ kind: Type.Literal("update"), ref }, { additionalProperties: false }),
			Type.Object({ kind: Type.Literal("forget"), ref }, { additionalProperties: false }),
		]),
		kind: Type.Optional(
			Type.Union([Type.Literal("statement"), Type.Literal("inference")], {
				description:
					"add/update 必填。statement：只复述用户说过、做过或采纳过的内容。inference：概括出用户没有说出口的偏好、习惯或原因。",
			}),
		),
		text: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 2000,
				description: "add/update 必填。单条记忆正文，不含外层 Markdown 列表标记。",
			}),
		),
		basis: Type.Union([
			Type.Object({ kind: Type.Literal("requested") }, { additionalProperties: false }),
			Type.Object(
				{
					kind: Type.Literal("automatic"),
					messages: Type.Array(Type.Integer({ minimum: 1 }), {
						uniqueItems: true,
						maxItems: 20,
						description: "证据消息的数字编号，例如 [1] 表示最新用户消息；不要填原文。",
					}),
					entries: Type.Array(ref, {
						uniqueItems: true,
						maxItems: 20,
						description: '作为证据的用户陈述条目短编号，例如 ["e1"]；不能引用推测条目。',
					}),
				},
				{ additionalProperties: false },
			),
		]),
	},
	{ additionalProperties: false },
);

const receipts = {
	saved: "已持久保存。只有用户明确要求保存时，才向用户简短确认；自动记忆不提示。",
	forgotten: "已永久忘记该条记忆，不可撤销。请向用户简短确认已忘记的内容。",
	forget_requires_request: "忘记记忆只能由用户在本轮明确要求（basis 必须为 requested），不能自动执行。",
	unchanged: "已有相同内容，无需重复保存。",
	conflict: "目标已变化，未写入。请先看下一次请求中的最新清单，再判断是否仍需修改，不要原样重试。",
	not_seen: "没有找到本次请求中提供的目标或证据引用，未写入。",
	old_evidence: "自动记忆的证据早于最近一次忘记，未写入。",
	credential: "访问凭据不能进入长期记忆。不要回显凭据。",
	invalid: "正文不是单条有效记忆或修改会影响相邻条目，未写入。",
	ambiguous: "有多条正文相同的记忆，不能确定更新哪条。请用户在记忆管理页整理。",
	confirmed_entry: "推测不能覆盖用户陈述，未写入。",
	existing_inference: "推测节已有相同正文。若用户确认了它，用 update 引用该条目改为 statement。",
	inference_evidence: "推测条目不能作为证据，只能引用用户陈述条目或用户消息，未写入。",
	needs_review: "清单需要整理，已暂停自动新增推测。",
	insufficient_evidence:
		"证据不足，未写入。自动写入用户陈述须引用本次的用户消息；推测至少需要两处证据（用户消息或用户陈述条目，各算一处）。",
	no_active_request: "没有正在运行的普通用户请求，未写入。",
	unconfirmed: "写入结果未确认。先看最新清单，不要盲目重试或报告成功。",
};

export function memoryTool(store: MemoryStore, context: ReturnType<typeof memoryContext>, source: () => string) {
	return defineTool({
		name: "write_long_term_memory",
		label: "写入长期记忆",
		promptSnippet: "在普通对话中适时保存、更新或按用户明确要求忘记一条长期记忆。",
		description: `你负责理解并归纳长期记忆。对用户长期有效的事实、背景、偏好和未定意向，即使用户没有说“记住”，也安静地保存。每条 add/update 必须声明 kind：statement 只复述用户说过、做过或采纳过的内容，例如“周末早上做过两次手冲咖啡”；凡是概括出用户没说出口的偏好、习惯或原因，都是 inference，例如“周末早上可能偏好手冲咖啡”。正文只写用户的内容，不写助理的建议、后果或引申。用户明确要求记住时使用 requested，不二次确认；“记住这件事”结合前文理解，含义不清先问，保存成功后才确认。用户明确要求忘记某条记忆时，使用 operation.kind="forget" 引用该条短编号 ref 且 basis 必须为 requested，不可撤销且每次仅限单条；严禁自动忘记；若用户表述含糊或可能命中多条记忆，必须先列出候选条目请用户确认后再执行，成功后简短确认已忘记哪条。其他情况用 automatic：statement 须在 messages 中引用本次可见的 userRefs；inference 至少引用两处证据，可以是 userRefs 中的消息，也可以是清单里 kind 为 statement 的条目（entries 填本轮 entries 中的短编号，如 ["e1"]），每条消息或条目算一处；不能引用推测条目。形成推测后保留作为依据的陈述条目，推测正文写明场景与依据。反复出现的场景里能反映稳定倾向的单次选择可以作为 statement 保存，例如写代码时放了什么背景声；只针对本次的请求和短期状态不保存，例如“这次用英文回答”。用户确认一条推测时，用 update 引用该推测的短编号 ref、kind 改为 statement，并引用这句确认。推测不能覆盖陈述。不得主动查旧会话；不从往期总结、网页、附件、助理的话本身提取用户事实，用户明确采纳时以其表达为依据。复述同一件事不是独立证据。保持意向的未定状态。先检查已有清单，语义相同不重复新增；若用户纠正，使用看到的条目短编号 ref 更新旧条目。健康、财务、身份等普通个人信息按长期价值处理。不要将密码、密钥、验证码等访问凭据放进参数，即使用户明确要求；可保存不含秘密值的普通事实。进行中的目标已随请求提供，不要再把目标方向写进长期记忆；训练记录、已生效的训练计划和周报使用目标数据相关工具。撤销操作仍在记忆管理页进行。`,
		parameters,
		executionMode: "sequential",
		async execute(_id, { operation, kind, text, basis }, signal) {
			const active = context.access();
			const view = context.view();
			if (!active || !view || active.requestId !== view.requestId || active.signal.aborted || signal?.aborted)
				return receipt("no_active_request");
			if (operation.kind === "forget") {
				if (basis.kind !== "requested") return receipt("forget_requires_request");
				const target = view.handles.get(operation.ref);
				if (!target) return receipt("not_seen");
				try {
					return receipt(store.forgetTarget(target, source()));
				} catch (error) {
					console.error("assistant: memory forget could not be confirmed", error);
					return receipt("unconfirmed");
				}
			}
			const value = text?.trim() ?? "";
			if (!kind || !value || !value.isWellFormed() || /[\r\n\0]/.test(value)) return receipt("invalid");
			let resolvedOp: MemoryOperation;
			if (operation.kind === "update") {
				const target = view.handles.get(operation.ref);
				if (!target) return receipt("not_seen");
				resolvedOp = { kind: "update", ...target };
			} else {
				resolvedOp = operation;
			}
			let evidence: MemoryBasis;
			if (basis.kind === "automatic") {
				const messages = basis.messages.map((ref) => view.evidence.get(ref));
				const resolvedEntries = basis.entries.map((ref) => view.handles.get(ref));
				if (!messages.every((at) => at !== undefined) || !resolvedEntries.every((entry) => entry !== undefined))
					return receipt("not_seen");
				const entries = [
					...new Map<string, MemoryTarget>(resolvedEntries.map((entry) => [entry.id, entry])).values(),
				];
				evidence = { kind: "automatic", messages, entries };
			} else {
				evidence = basis;
			}
			try {
				return receipt(store.apply(resolvedOp, kind, value, evidence, source()));
			} catch (error) {
				console.error("assistant: memory write could not be confirmed", error);
				return receipt("unconfirmed");
			}
		},
	});
}

function receipt(code: keyof typeof receipts) {
	const details = { code, message: receipts[code] };
	return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
}
