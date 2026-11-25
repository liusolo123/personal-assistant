// Attaches ephemeral request-only context blocks to the latest user message without mutating prior turns.
import type { UserMessage } from "@earendil-works/pi-ai";
import type { ContextWithSystemEvent } from "@earendil-works/pi-coding-agent";

const tagPattern = /^<(personal_assistant_[a-z_]+)>\n([\s\S]*)\n<\/\1>$/;

export function attachTurnContext(
	messages: ContextWithSystemEvent["messages"],
	blocks: readonly { tag: string; body: string }[],
): ContextWithSystemEvent["messages"] {
	if (!blocks.length) return messages;
	const index = messages.findLastIndex((message) => message.role === "user");
	if (index < 0) return messages;
	const input = messages[index];
	if (input.role !== "user") return messages;
	const existing =
		typeof input.content === "string"
			? input.content
				? [{ type: "text" as const, text: input.content }]
				: []
			: input.content;
	return messages.with(index, {
		...input,
		content: [
			...blocks.map(({ tag, body }) => ({ type: "text" as const, text: `<${tag}>\n${body}\n</${tag}>` })),
			...existing,
		],
	});
}

export function stripTurnContextText(content: UserMessage["content"]): string {
	if (typeof content === "string") return content;
	let start = 0;
	while (start < content.length) {
		const block = content[start];
		if (block.type !== "text" || !tagPattern.test(block.text)) break;
		start++;
	}
	return content
		.slice(start)
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("");
}

export function readTurnContext(
	message: ContextWithSystemEvent["messages"][number] | undefined,
	tag: string,
): string | undefined {
	if (message?.role !== "user" || typeof message.content === "string") return;
	for (const block of message.content) {
		if (block.type !== "text") break;
		const match = tagPattern.exec(block.text);
		if (!match) break;
		if (match[1] === tag) return match[2];
	}
}
