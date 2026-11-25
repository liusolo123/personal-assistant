// The model can suggest a side thread; explicit user commands authorize creation.
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export function validTitle(text: string): boolean {
	return text.length > 0 && text.length <= 60 && text.isWellFormed() && !/[\r\n]/.test(text) && !text.includes("\0");
}

export function sideThreadTool(
	activeInput: () => Promise<{ requestId: string; text: string } | undefined>,
	create: (requestId: string, title: string, state: "active" | "proposed", summary: string | null) => string,
) {
	return defineTool({
		name: "side_thread",
		label: "旁聊",
		description:
			"创建旁聊或显示待确认的旁聊建议。用户用「新建旁聊：标题」时直接创建空白旁聊；用「延续到旁聊：标题」时直接创建带摘要的旁聊。其他时候只建议，不创建。",
		parameters: Type.Object({
			title: Type.String({
				minLength: 1,
				maxLength: 60,
				description: "建议的旁聊名称；显式指令优先采用用户指定的名称",
			}),
			summary: Type.Optional(
				Type.String({
					minLength: 1,
					maxLength: 400,
					description:
						"仅在明确要求延续时提供。用自己的话只写相关安排和未决问题，不引用原话，不包含凭据。没有相关内容就写「没有待延续的安排或问题。」",
				}),
			),
		}),
		async execute(_id, args, signal) {
			const input = await activeInput();
			let result = "当前没有可执行旁聊操作的用户请求。";
			if (input && !signal?.aborted) {
				// Authorization comes from the current submitted text, never from model arguments or past history.
				const command = /^(?:请)?(新建旁聊|延续到旁聊)\s*[:：]\s*([^\r\n]+)$/.exec(input.text.trim());
				const title = (command?.[2] ?? args.title).trim();
				const summary = command?.[1] === "延续到旁聊" ? args.summary?.trim() : null;
				if (!validTitle(title)) result = "旁聊名称必须为 1 到 60 个字符。";
				else if (summary === undefined || summary === "") result = "请先给出简短的延续摘要。";
				else result = create(input.requestId, title, command ? "active" : "proposed", summary);
			}
			return { content: [{ type: "text", text: result }], details: undefined };
		},
	});
}
