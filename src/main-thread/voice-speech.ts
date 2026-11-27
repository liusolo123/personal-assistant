// Streaming speech sanitization and punctuation-based sentence chunker for realtime voice TTS (ADR 0039).
import type { SpeechChunker } from "./voice-types.ts";

export const screenNoticeText = "详细内容已显示在屏幕上。";
const firstChunkMinChars = 10;
const maxClauseChars = 80;

const hardEndPunctuation = new Set(["。", "！", "？", "；", "!", "?", ";"]);
const softPausePunctuation = new Set(["，", ",", "、", "：", ":"]);

export class SpeechSanitizerChunker implements SpeechChunker {
	#rawBuffer = "";
	#spokenBuffer = "";
	#inFence: "`" | "~" | null = null;
	#inDollarBlock = false;
	#inBracketBlock = false;
	#inTable = false;
	#atLineStart = true;
	#emittedAnyChunk = false;
	#lastEmittedNotice = false;

	push(delta: string): string[] {
		if (!delta) return [];
		this.#rawBuffer += delta;
		this.#consumeSafeLines(false);
		return this.#extractReadyChunks(false);
	}

	flush(): string[] {
		this.#consumeSafeLines(true);
		const chunks = this.#extractReadyChunks(true);
		return chunks;
	}

	#consumeSafeLines(final: boolean): void {
		while (this.#rawBuffer.length > 0) {
			if (this.#inFence) {
				const nl = this.#rawBuffer.indexOf("\n");
				if (nl < 0) {
					if (final) {
						this.#rawBuffer = "";
						this.#inFence = null;
					}
					return;
				}
				const line = this.#rawBuffer.slice(0, nl);
				this.#rawBuffer = this.#rawBuffer.slice(nl + 1);
				this.#atLineStart = true;
				const trimmed = line.trim();
				if (
					(this.#inFence === "`" && /^`{3,}\s*$/.test(trimmed)) ||
					(this.#inFence === "~" && /^~{3,}\s*$/.test(trimmed))
				) {
					this.#inFence = null;
				}
				continue;
			}

			if (this.#inDollarBlock) {
				const endIdx = this.#rawBuffer.indexOf("$$");
				if (endIdx < 0) {
					if (final) {
						this.#rawBuffer = "";
						this.#inDollarBlock = false;
					} else if (this.#rawBuffer.length > 1) {
						// Keep last char in case "$$" is split across chunks.
						this.#rawBuffer = this.#rawBuffer.slice(-1);
					}
					return;
				}
				this.#rawBuffer = this.#rawBuffer.slice(endIdx + 2);
				this.#inDollarBlock = false;
				this.#atLineStart = false;
				continue;
			}

			if (this.#inBracketBlock) {
				const endIdx = this.#rawBuffer.indexOf("\\]");
				if (endIdx < 0) {
					if (final) {
						this.#rawBuffer = "";
						this.#inBracketBlock = false;
					} else if (this.#rawBuffer.length > 1) {
						this.#rawBuffer = this.#rawBuffer.slice(-1);
					}
					return;
				}
				this.#rawBuffer = this.#rawBuffer.slice(endIdx + 2);
				this.#inBracketBlock = false;
				this.#atLineStart = false;
				continue;
			}

			const nl = this.#rawBuffer.indexOf("\n");
			if (nl >= 0) {
				const line = this.#rawBuffer.slice(0, nl);
				this.#rawBuffer = this.#rawBuffer.slice(nl + 1);
				this.#processCompleteLine(line);
				this.#atLineStart = true;
				continue;
			}

			// Partial line without newline yet.
			if (final) {
				const tail = this.#rawBuffer;
				this.#rawBuffer = "";
				this.#processCompleteLine(tail);
				return;
			}

			// Wait if line could still be a block opener (fence, table row, heading, $$ or \[).
			const trimmedStart = this.#rawBuffer.trimStart();
			if (
				this.#atLineStart &&
				(trimmedStart.length < 4 ||
					trimmedStart.startsWith("```") ||
					trimmedStart.startsWith("~~~") ||
					trimmedStart.startsWith("|") ||
					trimmedStart.startsWith("$$") ||
					trimmedStart.startsWith("\\["))
			) {
				return;
			}
			// If an inline block-math opener appears mid-line, wait for closing or newline.
			if (this.#rawBuffer.includes("$$") || this.#rawBuffer.includes("\\[") || this.#rawBuffer.includes("```")) {
				return;
			}
			// If we have a clear sentence boundary mid-line and no unclosed inline constructs, flush prefix for low latency!
			const safePrefixEnd = findSafeStreamingPrefix(this.#rawBuffer);
			if (safePrefixEnd > 0) {
				const prefix = this.#rawBuffer.slice(0, safePrefixEnd);
				this.#rawBuffer = this.#rawBuffer.slice(safePrefixEnd);
				this.#atLineStart = false;
				this.#appendSanitizedText(sanitizeInlineMarkdown(prefix));
			}
			return;
		}
	}

	#processCompleteLine(line: string): void {
		const trimmed = line.trim();

		// Fenced code block start
		if (/^`{3,}/.test(trimmed)) {
			this.#inTable = false;
			this.#inFence = "`";
			this.#appendNotice();
			return;
		}
		if (/^~{3,}/.test(trimmed)) {
			this.#inTable = false;
			this.#inFence = "~";
			this.#appendNotice();
			return;
		}

		// Markdown table rows
		if (isTableLine(trimmed)) {
			if (!this.#inTable) {
				this.#inTable = true;
				this.#appendNotice();
			}
			return;
		}
		this.#inTable = false;

		// Horizontal rule
		if (/^[-*_]{3,}$/.test(trimmed)) return;

		if (!trimmed) {
			if (this.#spokenBuffer && !this.#spokenBuffer.endsWith("\n")) {
				this.#spokenBuffer += "\n";
			}
			return;
		}

		// Handle block math within or starting on this line
		const processed = this.#stripBlockMathFromLine(line);
		if (!processed.trim()) return;

		// Strip line-leading Markdown block markers (headings, blockquotes, lists)
		const withoutBlockPrefix = processed
			.replace(/^\s*#{1,6}\s+/, "")
			.replace(/^\s*(?:>\s*)+/, "")
			.replace(/^\s*[-*+]\s+/, "")
			.replace(/^\s*\d+[.)]\s+/, "");

		const sanitized = sanitizeInlineMarkdown(withoutBlockPrefix);
		this.#appendSanitizedText(sanitized);
		if (sanitized.trim() && !endsWithSentencePunctuation(sanitized.trim())) {
			this.#spokenBuffer += "。";
		}
	}

	#stripBlockMathFromLine(line: string): string {
		let result = "";
		let i = 0;
		while (i < line.length) {
			if (line.startsWith("$$", i)) {
				const close = line.indexOf("$$", i + 2);
				this.#appendNotice();
				if (close >= 0) {
					i = close + 2;
				} else {
					this.#inDollarBlock = true;
					break;
				}
				continue;
			}
			if (line.startsWith("\\[", i)) {
				const close = line.indexOf("\\]", i + 2);
				this.#appendNotice();
				if (close >= 0) {
					i = close + 2;
				} else {
					this.#inBracketBlock = true;
					break;
				}
				continue;
			}
			result += line[i];
			i++;
		}
		return result;
	}

	#appendNotice(): void {
		if (this.#lastEmittedNotice) return;
		this.#lastEmittedNotice = true;
		if (this.#spokenBuffer.trim() && !endsWithSentencePunctuation(this.#spokenBuffer.trim())) {
			this.#spokenBuffer = `${this.#spokenBuffer.trimEnd()}。`;
		}
		this.#spokenBuffer += screenNoticeText;
	}

	#appendSanitizedText(text: string): void {
		const cleaned = text.replace(/\s+/g, " ").trim();
		if (!cleaned) return;
		if (cleaned !== screenNoticeText) this.#lastEmittedNotice = false;
		if (this.#spokenBuffer && !this.#spokenBuffer.endsWith(" ") && !this.#spokenBuffer.endsWith("\n")) {
			const lastChar = this.#spokenBuffer[this.#spokenBuffer.length - 1];
			const firstChar = cleaned[0];
			if (/[A-Za-z0-9]/.test(lastChar) && /[A-Za-z0-9]/.test(firstChar)) {
				this.#spokenBuffer += " ";
			}
		}
		this.#spokenBuffer += cleaned;
	}

	#extractReadyChunks(final: boolean): string[] {
		const out: string[] = [];
		while (this.#spokenBuffer.length > 0) {
			const cutIndex = this.#findCutIndex(this.#spokenBuffer);
			if (cutIndex < 0) break;
			const piece = this.#spokenBuffer.slice(0, cutIndex).trim();
			this.#spokenBuffer = this.#spokenBuffer.slice(cutIndex).trimStart();
			if (piece) {
				this.#emittedAnyChunk = true;
				out.push(piece);
			}
		}
		if (final) {
			const rest = this.#spokenBuffer.trim();
			this.#spokenBuffer = "";
			if (rest) {
				this.#emittedAnyChunk = true;
				out.push(rest);
			}
		}
		return out;
	}

	#findCutIndex(text: string): number {
		let visibleCount = 0;
		for (let i = 0; i < text.length; i++) {
			const ch = text[i];
			if (ch === "\n") {
				if (visibleCount > 0) return i + 1;
				continue;
			}
			if (!/\s/.test(ch)) visibleCount++;

			if (hardEndPunctuation.has(ch)) {
				return i + 1;
			}
			if (ch === ".") {
				// Avoid splitting decimals (3.14) or versions (v1.6) or ellipses.
				const prev = i > 0 ? text[i - 1] : "";
				const next = i + 1 < text.length ? text[i + 1] : "";
				const isDecimalOrIdent = /\d/.test(prev) && /\d/.test(next);
				const isNextDot = next === ".";
				const isBoundary = next === "" || /\s/.test(next) || /[\u4e00-\u9fff]/.test(next);
				if (!isDecimalOrIdent && !isNextDot && isBoundary && visibleCount >= 2) {
					return i + 1;
				}
			}
			// First-sentence early cut on comma/pause once minimum length is reached.
			if (!this.#emittedAnyChunk && visibleCount >= firstChunkMinChars && softPausePunctuation.has(ch)) {
				return i + 1;
			}
			// Long clause safeguard so run-on sentences still stream promptly.
			if (visibleCount >= maxClauseChars && softPausePunctuation.has(ch)) {
				return i + 1;
			}
		}
		return -1;
	}
}

export function sanitizeSpeechText(markdown: string): string {
	const chunker = new SpeechSanitizerChunker();
	const chunks = [...chunker.push(markdown), ...chunker.flush()];
	return chunks.join("");
}

function isTableLine(trimmed: string): boolean {
	if (!trimmed.startsWith("|")) return false;
	let pipes = 0;
	for (const ch of trimmed) if (ch === "|") pipes++;
	return pipes >= 2;
}

function endsWithSentencePunctuation(text: string): boolean {
	if (!text) return false;
	const last = text[text.length - 1];
	return hardEndPunctuation.has(last) || last === ".";
}

function findSafeStreamingPrefix(buffer: string): number {
	// Don't cut mid-line if there are unclosed inline delimiters (*, `, [, (, $, \).
	let lastBoundary = -1;
	for (let i = 0; i < buffer.length; i++) {
		const ch = buffer[i];
		if (hardEndPunctuation.has(ch) || softPausePunctuation.has(ch)) {
			lastBoundary = i + 1;
		}
	}
	if (lastBoundary <= 0) return -1;
	const candidate = buffer.slice(0, lastBoundary);
	if (hasUnbalancedInlineMarkup(candidate)) return -1;
	return lastBoundary;
}

function hasUnbalancedInlineMarkup(text: string): boolean {
	let backticks = 0;
	let openBrackets = 0;
	let openParens = 0;
	let dollars = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (ch === "`") backticks++;
		else if (ch === "[") openBrackets++;
		else if (ch === "]") openBrackets = Math.max(0, openBrackets - 1);
		else if (ch === "(") openParens++;
		else if (ch === ")") openParens = Math.max(0, openParens - 1);
		else if (ch === "$" && (i === 0 || text[i - 1] !== "\\")) dollars++;
	}
	if (backticks % 2 !== 0 || openBrackets > 0 || openParens > 0) return true;
	if (text.includes("\\(") && !text.includes("\\)")) return true;
	if (dollars % 2 !== 0 && !/\$\d/.test(text)) return true;
	if (/(?:\*\*|~~|__)/.test(text)) {
		const boldCount = (text.match(/\*\*/g) ?? []).length;
		const strikeCount = (text.match(/~~/g) ?? []).length;
		const underCount = (text.match(/__/g) ?? []).length;
		if (boldCount % 2 !== 0 || strikeCount % 2 !== 0 || underCount % 2 !== 0) return true;
	}
	return false;
}

function sanitizeInlineMarkdown(text: string): string {
	let out = text;
	// Images ![alt](url) -> alt or omit
	out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => alt.trim());
	// Markdown links [label](url) -> keep label unless label itself is a URL
	out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/gi, (_m, label: string) => {
		const trimmed = label.trim();
		if (/^https?:\/\//i.test(trimmed)) return screenNoticeText;
		return trimmed;
	});
	// Bare URLs
	out = out.replace(/https?:\/\/[^\s<>()]+/gi, () => screenNoticeText);
	// Inline LaTeX \( ... \)
	out = out.replace(/\\\((.+?)\\\)/g, (_m, expr: string) => sanitizeInlineMath(expr));
	// Inline LaTeX $ ... $ (avoid matching currency like $100 or $5.99)
	out = out.replace(
		/(?<!\\)\$(?!\s|\d+(?:[.,]\d+)?(?=$|[\s，。！？、；,;:.)）]))([^$\n，。！？]+?)(?<!\s)\$/g,
		(_m, expr: string) => sanitizeInlineMath(expr),
	);
	// Inline code `code`
	out = out.replace(/`([^`\n]+)`/g, "$1");
	// Bold / italic / strikethrough
	out = out.replace(/\*\*([^*\n]+)\*\*/g, "$1");
	out = out.replace(/__([^_\n]+)__/g, "$1");
	out = out.replace(/~~([^~\n]+)~~/g, "$1");
	out = out.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "$1");
	// Simple HTML tags
	out = out.replace(/<\/?[a-zA-Z][^>]*>/g, "");
	// Deduplicate repeated screen notices within the same line
	const repeated = new RegExp(`(?:${escapeRegExp(screenNoticeText)}\\s*){2,}`, "g");
	out = out.replace(repeated, screenNoticeText);
	return out;
}

function sanitizeInlineMath(expr: string): string {
	const trimmed = expr.trim();
	if (/\\[a-zA-Z]+|[_^{}]/.test(trimmed)) return "公式";
	return trimmed;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
