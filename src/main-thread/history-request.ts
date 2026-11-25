// Resolves an explicit request in the latest submitted message against the thread directory.
import type { HistoryRequest } from "./request-store.ts";

type Source = { id: string; title: string; state: string };
type Decision =
	| { kind: "ordinary" }
	| { kind: "clarify"; message: string }
	| { kind: "lookup"; request: HistoryRequest };

const courtesy =
	/^(?:(?:你帮我|你能不能|你能否|你可以|请问|请|麻烦|能不能|能否|可不可以|可以|能|我想|想|帮我|给我|替我|先|再)\s*)+/;
const action =
	/^(看看|看一看|看一下|看一眼|看下|查查看|查一查|查查|查一下|查下|查阅|查询|查找|查|翻一下|翻翻|翻看|翻|回看|回查|回顾|找一下|找找|找出|找|确认一下|核对一下|告诉我|(?:引用|贴出|复述|总结)(?:一下)?|看)\s*/;
const archive = /^(?:已经归档的|已归档的|归档的)\s*/;
const titleQuote = /^(?:「([^」]+)」|『([^』]+)』|“([^”]+)”|‘([^’]+)’|"([^"]+)"|《([^》]+)》)/;
const location = /^(?:从|在|去|把)\s*/;
const content =
	/^(?:上次|之前|上回|刚才|当时|那天|曾经|以前|前面|最后|一开始|已经|关于|有没有|有无|是否|说|写|聊|提|记|定|约|谁|哪|怎么|怎样|什么|多少|几)/;
const unspecified =
	/^(?:(?:之前|上次|另一个|其他|别的|那个|某个)\s*)*(?:旁聊|会话|对话|聊天记录)(?=[里中，,：:]|的|\s|$)/;
const questionSignal = /[?？]$|(?:怎么|怎样|什么|有没有|哪[个天次条]|[吗么呢]$)/;
const quoteAction =
	/(?:引用|贴出|给我看|看看|想看|发给我|逐字复述).{0,24}(?:原话|原文)|(?:原话|原文)(?:是什么|是怎么说的|怎么说的|发给我|贴出来|给我看|[。?？]?$)/;
const anotherSource =
	/[，,。；;！？?]\s*(?:(?:顺便|然后|也|再|还|并且|以及|同时|另外)\s*)?(?:请|帮我|能否|可以)?\s*(?:从|在|去|查阅|查一下|查下|翻翻|看看|引用)[^，,。；;！？?]{0,90}(?:旁聊|会话|对话|聊天|[「『“《]|里面|里(?:的|上次|之前))/;
const declined =
	/(?:不要|别|不用|无需|不必|不准|不许|不能|不可以)\s*(?:真的|实际|现在|再|去|帮我)?\s*(?:查|翻|读|看(?:这|其他|另一个|那个|该|会话|旁聊)|访问|执行)|(?:只是|仅是|仅作)(?:个|一个)?(?:例子|示例|举例)/;

export function resolveHistoryRequest(text: string, currentId: string, sources: Source[]): Decision {
	const ordinary: Decision = { kind: "ordinary" };
	const input = text.trim().normalize("NFC");
	// Do not take permission from examples, pasted paragraphs, or a negated request.
	if (/[\r\n]/.test(input) || declined.test(input)) return ordinary;
	const sentence = input.replace(courtesy, "");
	const leading = action.exec(sentence);
	const target = (leading ? sentence.slice(leading[0].length) : sentence).replace(location, "");
	const archived = archive.test(target);
	const reference = target.replace(archive, "");
	const visible = sources.filter(({ state }) => state !== "proposed");
	const quoted = titleQuote.exec(reference);
	const candidates = quoted
		? [{ title: quoted.slice(1).find(Boolean)?.trim() ?? "", rest: reference.slice(quoted[0].length) }]
		: [...new Set(visible.map(({ title }) => title.normalize("NFC")))].flatMap((title) =>
				reference.startsWith(title) ? [{ title, rest: reference.slice(title.length) }] : [],
			);
	const parsed = candidates.flatMap(({ title, rest }) => {
		const question = readQuestion(rest, quoted !== null);
		return question ? [{ title, question }] : [];
	});
	const first = parsed[0];
	const looksCrossThread =
		unspecified.test(reference) || /(?:旁聊|会话|对话)(?:里|中|的历史|的聊天记录)/.test(reference);
	const combined = candidates.some(({ rest }) => /^\s*(?:、|和|或|以及|还有)/.test(rest));
	if (!first) {
		if (leading && (looksCrossThread || combined || quoted)) {
			return { kind: "clarify", message: "你想查哪一个会话？请说出一个会话名称和要查的问题。" };
		}
		return ordinary;
	}

	const followup = first.question.replace(courtesy, "");
	const nextAction = action.exec(followup);
	if (
		!leading &&
		!nextAction &&
		!(sentence.startsWith("把") && quoteAction.test(followup)) &&
		!(content.test(followup) && questionSignal.test(followup))
	)
		return ordinary;
	const coordinated = followup
		.split(/(?:以及|还有|和|或|、)\s*/)
		.slice(1)
		.some((part) =>
			visible.some(({ title }) => part.startsWith(title) && readQuestion(part.slice(title.length), false)),
		);
	if (parsed.length > 1 || coordinated || anotherSource.test(first.question)) {
		return { kind: "clarify", message: "这条消息涉及多个可能的来源。请先指定要查的一个会话。" };
	}
	const matches = visible.filter(
		({ title, state }) => title.normalize("NFC") === first.title && (!archived || state === "archived"),
	);
	if (matches.length > 1) {
		return { kind: "clarify", message: "有多个同名会话。请说明是否指已归档的会话，或先改名区分。" };
	}
	const source = matches[0];
	if (!source) return { kind: "clarify", message: "未找到这个会话。请确认会话名称后重试。" };
	if (source.id === currentId) return ordinary;

	const quote =
		!/(?:不要|不用|别|不必|无需)\s*(?:引用|贴出|给我)?\s*(?:原话|原文|逐字)/.test(first.question) &&
		(/^(?:引用|贴出)/.test(leading?.[1] ?? nextAction?.[1] ?? "") || quoteAction.test(first.question));
	return { kind: "lookup", request: { sourceId: source.id, question: first.question, quote } };
}

function readQuestion(rest: string, quoted: boolean): string | undefined {
	const remainder = rest.trimStart();
	const container = /^(?:(?:这个|那个)\s*)?(?:旁聊|会话|对话|聊天)(?!记录)\s*/.exec(remainder);
	const tail = container ? remainder.slice(container[0].length) : remainder;
	const separator = /^(?:[:：]|里面|当中|中的|里的|[里中](?![心间点文])|的(?=历史|聊天记录|对话记录|原话|原文))/.exec(
		tail,
	);
	if (!separator && !((container || quoted) && content.test(tail.replace(/^[，,]\s*/, "")))) return;
	const question = (separator ? tail.slice(separator[0].length) : tail).replace(/^[\s，,：:]+/, "").trim();
	// A bare title followed by one character like “中” could be a different, longer title.
	if (
		!container &&
		!quoted &&
		separator &&
		/^[里中]$/.test(separator[0]) &&
		!/^\s/.test(tail.slice(1)) &&
		!content.test(question) &&
		!action.test(question) &&
		!courtesy.test(question)
	)
		return;
	return question || undefined;
}
