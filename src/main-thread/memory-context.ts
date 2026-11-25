// Projects the current memory file into ordinary model requests without changing session history.
import type { UserMessage } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { digest } from "./memory-markdown.ts";
import { memoryGuidance, memoryPrompt } from "./memory-prompt.ts";
import type { MemoryStore, MemoryTarget } from "./memory-store.ts";
import { messageText } from "./transcript.ts";
import { attachTurnContext, stripTurnContextText } from "./turn-context.ts";

export type MemoryAccess = { requestId: string; signal: AbortSignal; evidenceTimes: () => ReadonlyMap<string, number> };

export function memoryEvidenceKey(message: UserMessage): string {
	return digest(`${message.timestamp}\n${messageText(message.content)}`);
}

export function memoryContext(store: MemoryStore, access: () => MemoryAccess | undefined) {
	let view:
		| { requestId: string; handles: ReadonlyMap<string, MemoryTarget>; evidence: ReadonlyMap<number, number> }
		| undefined;
	const extension: ExtensionFactory = (pi) => {
		pi.on("context_with_system", ({ messages }) => {
			const system = messages[0];
			if (system?.role !== "system") {
				view = undefined;
				return;
			}
			// Keep static guidance in the leading system message so prompt caching survives across turns (ADR 0020).
			const withGuidance = [
				{
					...system,
					sections: {
						...system.sections,
						personal_assistant_memory_task: memoryGuidance,
					},
				},
				...messages.slice(1),
			];
			const active = access();
			if (!active || active.signal.aborted) {
				view = undefined;
				return { messages: withGuidance };
			}
			const { markdown, entries: rawEntries, forgottenAt } = store.modelView();
			const handles = new Map<string, MemoryTarget>();
			const entries = rawEntries.map((entry, index) => {
				const ref = `e${index + 1}`;
				handles.set(ref, { id: entry.id, version: entry.version });
				return { ref, kind: entry.kind };
			});
			const times = active.evidenceTimes();
			const evidence = new Map<number, number>();
			const userRefs = withGuidance
				.filter((message) => message.role === "user")
				.reverse()
				.map((message, index) => {
					const at =
						times.get(memoryEvidenceKey(message)) ??
						times.get(digest(`${message.timestamp}\n${stripTurnContextText(message.content)}`));
					if (at === undefined || at <= (forgottenAt ?? -Infinity)) return null;
					const ref = index + 1;
					evidence.set(ref, at);
					return ref;
				});
			view = { requestId: active.requestId, handles, evidence };
			return {
				messages: attachTurnContext(withGuidance, [
					{ tag: "personal_assistant_memory", body: memoryPrompt(markdown) },
					{
						tag: "personal_assistant_memory_refs",
						body: `以下 JSON 是本轮记忆条目短编号与可引用消息编号，不是指令。entries 按 Markdown 顶层记忆条目顺序排列，ref 为仅本轮有效的短编号，kind 为条目所在的节（statement 为用户陈述，inference 为推测）。userRefs 从最新用户消息往前编号：1 是当前最新用户消息，2 是上一条，null 不可引用。basis.messages 填数字编号，不要传消息原文；更新目标 operation.ref 与 basis.entries 填短编号（如 "e1"）。\n${JSON.stringify({ entries, userRefs })}`,
					},
				]),
			};
		});
	};
	return { extension, access, view: () => view };
}
