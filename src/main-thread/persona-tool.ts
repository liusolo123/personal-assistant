// Lets the model propose a one-time persona draft during onboarding, never writing it directly (ADR 0040).
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	emptyPersonaFields,
	type PersonaStore,
	parsePersonaInput,
	personaLimits,
	stylePresetMeta,
} from "./persona-store.ts";

const toolName = "submit_persona_draft";

const presetIds = stylePresetMeta.map(({ id }) => Type.Literal(id));

const parameters = Type.Object(
	{
		userAddress: Type.Optional(
			Type.String({ description: `希望助理怎么称呼用户，最多 ${personaLimits.userAddress} 个字，不含首尾空白。` }),
		),
		assistantName: Type.Optional(
			Type.String({
				description: `用户希望怎么称呼助理，最多 ${personaLimits.assistantName} 个字；留空表示默认 Clio。`,
			}),
		),
		stylePresets: Type.Optional(
			Type.Array(Type.Union(presetIds), {
				uniqueItems: true,
				maxItems: personaLimits.stylePresets,
				description:
					"回复风格预设标识，最多三个：concise 简洁直接、warm 温暖陪伴、professional 专业严谨、humorous 轻松幽默、rational 理性克制。",
			}),
		),
		styleNotes: Type.Optional(
			Type.String({ description: `对回复风格的补充说明，最多 ${personaLimits.styleNotes} 个字。` }),
		),
		basePersona: Type.Optional(
			Type.String({ description: `助理的基础角色设定，最多 ${personaLimits.basePersona} 个字。` }),
		),
		keepDefault: Type.Optional(
			Type.Boolean({ description: "用户明确表示暂时不设置、保持默认 Clio 设定时传 true，此时忽略其他字段。" }),
		),
	},
	{ additionalProperties: false },
);

const receipts = {
	submitted: "角色设定草案已提交，正在等待用户点击卡片上的「确认保存」。不要声称已经保存或已经生效。",
	keep_default: "已提交「沿用默认 Clio 设定」草案，正在等待用户点击「确认保存」。不要声称已经保存。",
	locked: "角色设定已经锁定，不能通过对话修改。请提示用户在界面右上角的角色设定面板中手动修改，不要假装已经改好。",
	no_active_request: "当前没有正在运行的普通对话请求，未提交草案。",
};

type ReceiptDetails = {
	code: keyof typeof receipts | "invalid";
	message: string;
	fields?: Record<string, string>;
};

export function personaDraftTool(store: PersonaStore, threadId: string, requestId: () => string | undefined) {
	return defineTool({
		name: toolName,
		label: "提交角色设定草案",
		promptSnippet: "仅在角色设定尚未初始化时，把与用户聊定的称呼、风格与基础人设整理成待确认草案。",
		promptGuidelines: [
			"提交角色设定草案后，明确告诉用户需要点击卡片上的「确认保存」才会生效；不要反复提交内容相同的草案。",
		],
		description:
			"初次配置角色设定时，把与用户确定的四项内容整理成草案，等待用户确认。四项均可留空以沿用默认 Clio 设定；用户表示保持默认时传 keepDefault=true。角色设定已经锁定后不要调用；用户要求修改时，请让用户到界面右上角的角色设定面板手动修改。",
		parameters,
		executionMode: "sequential",
		prepareLoadout() {
			return store.snapshot().initialized ? { hiddenDeclarations: [toolName] } : undefined;
		},
		async execute(_id, args, signal) {
			if (store.snapshot().initialized) return receipt("locked");
			const activeRequestId = requestId();
			if (!activeRequestId || signal?.aborted) return receipt("no_active_request");
			if (args.keepDefault === true) {
				const outcome = store.submitDraft({
					threadId,
					requestId: activeRequestId,
					fields: emptyPersonaFields(),
					keepDefault: true,
				});
				return outcome.kind === "created" ? receipt("keep_default") : receipt("locked");
			}
			const parsed = parsePersonaInput(args);
			if (!parsed.ok) {
				const details: ReceiptDetails = {
					code: "invalid",
					fields: parsed.fields,
					message: "草案字段不合法，未提交。",
				};
				return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
			}
			const outcome = store.submitDraft({
				threadId,
				requestId: activeRequestId,
				fields: parsed.fields,
				keepDefault: false,
			});
			return outcome.kind === "created" ? receipt("submitted") : receipt("locked");
		},
	});
}

function receipt(code: keyof typeof receipts): { content: { type: "text"; text: string }[]; details: ReceiptDetails } {
	const details: ReceiptDetails = { code, message: receipts[code] };
	return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
}
