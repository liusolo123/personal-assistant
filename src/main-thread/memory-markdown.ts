// Locates top-level Markdown list items and the section that gives each one its kind.
import { createHash } from "node:crypto";
import { lexer, type Tokens } from "marked";

export type MemoryKind = "statement" | "inference";
// `kind` is null for an item outside both sections; only a file from before the sections has one.
export type MemoryEntry = { id: string; text: string; kind: MemoryKind | null; start: number; end: number };

export function digest(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

export function memoryEntries(markdown: string): MemoryEntry[] {
	return memoryLayout(markdown).entries;
}

const sectionTitles = { statement: "用户陈述", inference: "推测" } as const;

/** Builds a memory file with both sections around the given Markdown bodies. */
export function sectionedMemory(statements: string, inferences: string): string {
	const body = (text: string) => (text ? `\n${text}\n` : "");
	return `# 长期记忆\n\n## ${sectionTitles.statement}\n${body(statements)}\n## ${sectionTitles.inference}\n${body(inferences)}`;
}

/** Whether every entry sits in a section and both sections exist. */
export function isSectioned(markdown: string): boolean {
	const { entries, ends } = memoryLayout(markdown);
	return ends.size === 2 && entries.every(({ kind }) => kind !== null);
}

/** Reads the kind of a raw list item from a file before the sections, where only a `[推测]` prefix marked it. */
export function legacyItem(raw: string): { raw: string; kind: MemoryKind } {
	const match = /^( {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+)\[推测\][ \t]*/.exec(raw);
	return match ? { raw: `${match[1]}${raw.slice(match[0].length)}`, kind: "inference" } : { raw, kind: "statement" };
}

/**
 * Rewrites a file into the two sections. Items keep their section, or move by their legacy prefix; top-level
 * headings become third-level ones under 用户陈述. `placed` maps each old entry id to its text and kind afterwards.
 */
export function migrateMemory(markdown: string) {
	const { entries, headings } = memoryLayout(markdown);
	const placed = new Map<string, { text: string; kind: MemoryKind }>();
	const moved: string[] = [];
	const edits: { start: number; end: number; text: string }[] = [];
	for (const entry of entries) {
		const legacy = legacyItem(markdown.slice(entry.start, entry.end));
		const kind = entry.kind ?? legacy.kind;
		placed.set(entry.id, { text: legacyItem(`- ${entry.text}`).raw.slice(2), kind });
		if (kind === "inference") {
			moved.push(legacy.raw);
			edits.push({ start: entry.start, end: entry.end, text: "" });
		} else if (legacy.raw !== markdown.slice(entry.start, entry.end))
			edits.push({ start: entry.start, end: entry.end, text: legacy.raw });
	}
	for (const [index, { start, end, depth, title }] of headings.entries()) {
		if (depth > 2) continue;
		const own = title === sectionTitles.statement || title === sectionTitles.inference;
		const leading = index === 0 && depth === 1 && title === "长期记忆";
		edits.push({ start, end, text: own || leading ? "" : `### ${title}` });
	}
	let body = markdown;
	for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
		body = `${body.slice(0, start)}${text}${body.slice(end)}`;
	}
	const result = sectionedMemory(body.trim().replace(/\n{3,}/g, "\n\n"), moved.join("\n\n"));
	const expected = [...placed.values()].map(({ text, kind }) => `${kind}\n${text}`).sort();
	const actual = memoryEntries(result)
		.map(({ text, kind }) => `${kind}\n${text}`)
		.sort();
	if (!isSectioned(result) || expected.join("\0") !== actual.join("\0"))
		throw new Error("MEMORY.md could not be split into sections without changing its entries");
	return { markdown: result, placed };
}

/** Appends a raw list item at the end of the section for `kind`, adding the section heading when it is missing. */
export function appendEntry(markdown: string, kind: MemoryKind, item: string): string {
	const end = memoryLayout(markdown).ends.get(kind);
	if (end === undefined) return `${markdown.replace(/\n*$/, "\n\n")}## ${sectionTitles[kind]}\n\n${item}\n`;
	const tail = markdown.slice(end);
	// A blank line on both sides keeps the item from joining a neighbouring paragraph or list.
	return `${markdown.slice(0, end).replace(/\n*$/, "\n\n")}${item}\n${tail ? `\n${tail}` : ""}`;
}

function memoryLayout(markdown: string) {
	const entries: MemoryEntry[] = [];
	const headings: { start: number; end: number; depth: number; title: string }[] = [];
	// Where each section ends: the next heading of level one or two, or the end of the file.
	const ends = new Map<MemoryKind, number>();
	const seen = new Map<string, number>();
	let section: MemoryKind | null = null;
	let offset = 0;
	for (const token of lexer(markdown)) {
		const start = markdown.indexOf(token.raw, offset);
		if (start < 0) throw new Error("Markdown lexer returned a block outside its source");
		offset = start + token.raw.length;
		if (token.type === "heading") {
			// Marked's open-ended extension token type does not narrow to its built-in heading.
			const heading = token as Tokens.Heading;
			headings.push({
				start,
				end: start + heading.raw.replace(/\n+$/, "").length,
				depth: heading.depth,
				title: heading.text.trim(),
			});
			if (heading.depth > 2) continue;
			if (section) ends.set(section, start);
			const title = heading.text.trim();
			section =
				heading.depth !== 2
					? null
					: title === sectionTitles.statement
						? "statement"
						: title === sectionTitles.inference
							? "inference"
							: null;
			if (section) ends.set(section, markdown.length);
			continue;
		}
		if (token.type !== "list") continue;
		// Marked's open-ended extension token type does not narrow to its built-in list.
		const list = token as Tokens.List;
		let cursor = start;
		for (const item of list.items) {
			const text = item.text.trim();
			const key = digest(text);
			const count = (seen.get(key) ?? 0) + 1;
			seen.set(key, count);
			const end = cursor + item.raw.replace(/(?:\n[ \t]*)+$/, "").length;
			if (text) entries.push({ id: `${key}-${count}`, text, kind: section, start: cursor, end });
			cursor += item.raw.length;
		}
	}
	return { entries, ends, headings };
}

export function memoryRisk(text: string): "credential" | "sensitive" | "ordinary" {
	const value = text.normalize("NFKC");
	if (
		/(?:密码|口令|密钥|秘钥|验证码|助记词|私钥|访问令牌|恢复码|passwords?|passphrases?|api[\s_-]*keys?|(?:access|auth|refresh)[\s_-]*tokens?|client[\s_-]*secrets?|private[\s_-]*keys?|seed phrase|one[\s-]*time code|\bOTP\b|\bPIN[\s:=：]*\d|-----BEGIN [^-]*PRIVATE KEY-----|\b(?:sk|ghp|github_pat|oc_sk)[-_][\w-]{8,}|\bBearer\s+[\w.-]{8,})/iu.test(
			value,
		)
	)
		return "credential";
	if (
		/(?:健康|病|诊断|症状|过敏|药|手术|医疗|血压|心率|抑郁|体重|怀孕|财务|薪[金资酬水]|工资|收入|存款|账户|银行卡|信用卡|负债|净资产|税号|身份证|护照|证件|身份|住址|家庭地址|地址|手机号|电话号码|出生|生日|姓名|真名|我叫|邮箱|宗教|政治|性取向|每月.{0,4}(?:赚|挣)|health|diagnos|medic|allerg|diabet|salary|income|passport|address|phone number|credit card|social security|birth date|\b\d{17}[\dX]\b|1[3-9]\d{9}|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,})/iu.test(
			value,
		)
	)
		return "sensitive";
	return "ordinary";
}

// Catches recognizable secret values, not ordinary facts about credentials. This is not a leak detector.
export function containsMemoryCredential(text: string): boolean {
	const value = text.normalize("NFKC");
	return (
		/-----BEGIN [^-]*PRIVATE KEY-----|\b(?:sk|ghp|github_pat|oc_sk)[-_][\w-]{8,}|\bBearer\s+[\w.-]{8,}/iu.test(
			value,
		) ||
		/(?:密码|口令|密钥|秘钥|验证码|助记词|私钥|(?:访问|刷新|认证)令牌|恢复码|password|passphrase|api[\s_-]*key|(?:access|auth|refresh)[\s_-]*token|client[\s_-]*secret|private[\s_-]*key|seed phrase|one[\s-]*time code|\bOTP\b|\bPIN\b)\s*(?:[:=]|是|为|\bis\b)\s*[`"“']?[\w+/.-]{3,}|(?:验证码|\bOTP\b|\bPIN\b)\s*\d{4,8}\b/iu.test(
			value,
		)
	);
}
