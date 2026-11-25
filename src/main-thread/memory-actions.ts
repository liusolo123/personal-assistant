// Handles explicit memory changes from the submitted message, never from model output.
import { memoryEntries, memoryRisk } from "./memory-markdown.ts";
import type { MemoryStore } from "./memory-store.ts";

type Change =
	| { kind: "remember"; text: string }
	| { kind: "correct"; target: string; text: string }
	| { kind: "forget"; target: string };
type Pending = { change: Exclude<Change, { kind: "forget" }>; version: string; expiresAt: number };

const consent = /^(?:我)?(?:明确)?同意(?:在)?跨会话(?:使用|共享)(?:这条(?:记忆|信息))?[。！!]?$/;
const refusal = "密码、密钥、验证码等凭据不会写入长期记忆。";
const trainingRecord =
	/训练记录|(?:今天|今晚|今早|今晨|昨天|昨晚|昨早|前天|[上本这]周[一二三四五六日天]|\d{1,2}月\d{1,2}[日号]|\d{4}-\d{2}-\d{2})[^。！？\n]*(?:跑了|跑完|跑步|户外跑|跑步机|力量训练)/;

export function memoryActions(getStore: () => MemoryStore, getSource: () => string) {
	let pending: Pending | undefined;
	return (input: string | undefined): string | undefined => {
		const previous = pending;
		pending = undefined;
		if (input === undefined) return;
		const text = input.trim();
		const approved = consent.test(text);
		if (approved && (!previous || previous.expiresAt < Date.now()))
			return "当前没有待确认的记忆，请重新提出要记住的信息。";
		const change = approved ? previous?.change : parseChange(text);
		if (!change) return;
		const store = getStore();
		const snapshot = store.snapshot();
		const source = getSource();
		if (approved && previous?.version !== snapshot.version) return "记忆已更新，请重新提出这次修改。";
		const entries = memoryEntries(snapshot.markdown);
		const target = change.kind === "remember" ? undefined : matchTarget(change.target, entries);
		if (change.kind !== "remember" && !target)
			return "没有找到唯一对应的记忆。请说出更具体的旧内容，或在长期记忆页选择条目。";
		if (change.kind === "forget" && target) {
			return store.forget(snapshot.version, target.id, source).kind === "saved"
				? "已忘记这条长期记忆。原对话不变。"
				: "没有忘记这条内容。请检查长期记忆页的 Markdown 格式后重试。";
		}
		if (change.kind === "forget") return;
		const value = change.text;
		if (!value || value.length > 2000) return "请用不超过 2000 字的一段话说明要保存的内容。";
		const risk = memoryRisk(value);
		if (risk === "credential") return refusal;
		if (risk === "sensitive" && !approved) {
			pending = { change, version: snapshot.version, expiresAt: Date.now() + 10 * 60_000 };
			return "这条信息可能涉及隐私。保存后，它会随其他会话的普通请求发送给模型。若你同意，请在本会话回复「同意跨会话使用」。";
		}
		if (target?.text === value || (!target && entries.some((entry) => entry.text === value)))
			return "这条内容已经在长期记忆里。";
		if (!store.write(value, target, source)) return "没有保存。请检查长期记忆页的 Markdown 格式后重试。";
		return change.kind === "correct" ? `已更正：${value}` : `已记住：${value}`;
	};
}

function parseChange(input: string): Change | undefined {
	if (/[\r\n?？]/.test(input) || /(?:只是|仅为|这是)(?:一个|个)?(?:例子|示例)/.test(input)) return;
	const text = input.replace(/^(?:(?:请|麻烦|可以|你|帮我|替我|我想|能不能)\s*)+/, "");
	const correction =
		/^(?:(?:更正|纠正|更新)(?:一下)?(?:长期)?记忆[：:\s]*|(?:把|将)(?:长期)?记忆(?:里|中)(?:的)?)(.+?)(?:[，,]?\s*(?:改成|改为|更正为|换成)|\s*[→])\s*(.+)$/.exec(
			text,
		);
	if (correction) return { kind: "correct", target: clean(correction[1]), text: clean(correction[2]) };
	const forget = /^(?:在长期记忆里)?(?:忘掉|忘记|从记忆里删掉)\s*(?:长期记忆中的|记忆里(?:的)?)?\s*(.+)$/.exec(text);
	if (forget) return { kind: "forget", target: clean(forget[1]) };
	const explicit =
		/^(?:(?:把|将)(.+?)(?:记在长期记忆里|加到长期记忆(?:里)?|存到长期记忆(?:里)?)[。！!]*|(?:记住|加入长期记忆|存到长期记忆)\s*(.*))$/.exec(
			text,
		);
	if (explicit) return { kind: "remember", text: clean(explicit[1] ?? explicit[2]) };
	// A generic “write this down” must not intercept a dated workout before the model sees it.
	if (trainingRecord.test(text)) return;
	const remember = /^(?:(?:把|将)(.+?)记下来[。！!]*|(?:记下来|记下|记一下)\s*(.*))$/.exec(text);
	if (remember) return { kind: "remember", text: clean(remember[1] ?? remember[2]) };
}

function clean(text: string): string {
	return text
		.replace(/^[\s：:，,]+/, "")
		.trim()
		.replace(/[。！!]+$/, "")
		.replace(
			/^(?:「(.+)」|『(.+)』|“(.+)”|"(.+)")$/,
			(_whole, a: string | undefined, b: string | undefined, c: string | undefined, d: string | undefined) =>
				a ?? b ?? c ?? d ?? "",
		)
		.trim();
}

function matchTarget(target: string, entries: ReturnType<typeof memoryEntries>) {
	if (!target) return;
	const normalize = (text: string) =>
		text
			.normalize("NFKC")
			.replace(/[。！!，,\s]/g, "")
			.toLowerCase();
	const key = normalize(target);
	if (!key) return;
	const exact = entries.filter(({ text }) => normalize(text) === key);
	const matches = exact.length ? exact : entries.filter(({ text }) => normalize(text).includes(key));
	return matches.length === 1 ? matches[0] : undefined;
}
