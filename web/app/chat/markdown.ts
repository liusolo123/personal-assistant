// Renders untrusted assistant Markdown and LaTeX math without executing HTML or loading remote media.
import katex from "katex";
import "katex/dist/katex.min.css";
import { Marked, type TokenizerAndRendererExtension } from "marked";

type MathToken = {
	type: "mathBlock" | "mathInline";
	raw: string;
	text: string;
	displayMode: boolean;
};

function renderLatex(expr: string, displayMode: boolean): string {
	const html = katex.renderToString(expr.trim(), {
		displayMode,
		throwOnError: false,
		strict: false,
		trust: false,
		output: "htmlAndMathml",
	});
	return displayMode
		? `<div class="math-scroll" tabindex="0" role="region" aria-label="数学公式">${html}</div>`
		: html;
}

const mathBlockExtension: TokenizerAndRendererExtension = {
	name: "mathBlock",
	level: "block",
	start(src) {
		const match = /(?:^|\n)[ \t]*(?:\$\$|\\\[)/.exec(src);
		return match ? match.index + (match[0].startsWith("\n") ? 1 : 0) : undefined;
	},
	tokenizer(src) {
		const dollar = /^[ \t]*\$\$([\s\S]+?)\$\$[ \t]*(?:\n+|$)/.exec(src);
		if (dollar?.[1].trim()) {
			return {
				type: "mathBlock",
				raw: dollar[0],
				text: dollar[1].trim(),
				displayMode: true,
			} satisfies MathToken;
		}
		const bracket = /^[ \t]*\\\[([\s\S]+?)\\\][ \t]*(?:\n+|$)/.exec(src);
		if (bracket?.[1].trim()) {
			return {
				type: "mathBlock",
				raw: bracket[0],
				text: bracket[1].trim(),
				displayMode: true,
			} satisfies MathToken;
		}
		return undefined;
	},
	renderer(token) {
		return `${renderLatex(String(token.text ?? ""), true)}\n`;
	},
};

const mathInlineExtension: TokenizerAndRendererExtension = {
	name: "mathInline",
	level: "inline",
	start(src) {
		for (let i = 0; i < src.length; i++) {
			if (src[i] === "\\" && i + 1 < src.length) {
				if (src[i + 1] === "(" || src[i + 1] === "[") return i;
				i++;
				continue;
			}
			if (src[i] === "$") return i;
		}
		return undefined;
	},
	tokenizer(src) {
		const paren = /^\\\(([\s\S]+?)\\\)/.exec(src);
		if (paren?.[1].trim()) {
			return {
				type: "mathInline",
				raw: paren[0],
				text: paren[1].trim(),
				displayMode: false,
			} satisfies MathToken;
		}
		const bracket = /^\\\[([\s\S]+?)\\\]/.exec(src);
		if (bracket?.[1].trim()) {
			return {
				type: "mathInline",
				raw: bracket[0],
				text: bracket[1].trim(),
				displayMode: true,
			} satisfies MathToken;
		}
		const doubleDollar = /^\$\$([^$\n]+?)\$\$/.exec(src);
		if (doubleDollar?.[1].trim()) {
			return {
				type: "mathInline",
				raw: doubleDollar[0],
				text: doubleDollar[1].trim(),
				displayMode: true,
			} satisfies MathToken;
		}
		const singleDollar = /^\$(?!\$)(?!\s)((?:\\.|[^$\\\n`])+?)(?<!\s)\$(?!\d)/.exec(src);
		if (singleDollar?.[1].trim()) {
			return {
				type: "mathInline",
				raw: singleDollar[0],
				text: singleDollar[1].trim(),
				displayMode: false,
			} satisfies MathToken;
		}
		return undefined;
	},
	renderer(token) {
		return renderLatex(String(token.text ?? ""), Boolean(token.displayMode));
	},
};

const markdown = new Marked({
	gfm: true,
	breaks: true,
	extensions: [mathBlockExtension, mathInlineExtension],
	renderer: {
		html({ text, block }) {
			const literal = escapeHtml(text);
			return block ? `<p class="markdown-literal">${literal}</p>` : literal;
		},
		link({ href, tokens }) {
			const label = this.parser.parseInline(tokens);
			if (!/^https?:\/\//i.test(href)) return label;
			try {
				const url = new URL(href);
				if (url.username || url.password) return label;
				return `<a href="${escapeHtml(url.href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
			} catch {
				return label;
			}
		},
		image({ text }) {
			return escapeHtml(text);
		},
	},
});

export function renderReplyMarkdown(container: HTMLElement, text: string): void {
	const template = document.createElement("template");
	try {
		// Only Markdown's own formatting tags and KaTeX output (trust: false) survive the overrides above.
		const parsed = markdown.parse(text);
		template.innerHTML = typeof parsed === "string" ? parsed : "";
		for (const block of template.content.querySelectorAll("table, pre")) {
			const scroller = document.createElement("div");
			scroller.className = "markdown-scroll";
			scroller.tabIndex = 0;
			scroller.setAttribute("role", "region");
			scroller.setAttribute("aria-label", block.tagName === "TABLE" ? "表格" : "代码块");
			if (block.tagName === "PRE") {
				const wrapper = document.createElement("div");
				wrapper.className = "code-block-shell";
				const bar = document.createElement("div");
				bar.className = "code-block-bar";
				const codeClass = block.querySelector("code")?.className ?? "";
				const langMatch = /\blanguage-([a-zA-Z0-9_+#.-]+)\b/.exec(codeClass);
				if (langMatch) {
					const lang = document.createElement("span");
					lang.className = "code-block-lang";
					lang.textContent = langMatch[1];
					bar.append(lang);
				}
				const copy = document.createElement("button");
				copy.type = "button";
				copy.className = "copy-btn code-copy-btn";
				copy.textContent = "复制代码";
				bar.append(copy);
				block.replaceWith(wrapper);
				scroller.append(block);
				wrapper.append(bar, scroller);
			} else {
				block.replaceWith(scroller);
				scroller.append(block);
			}
		}
	} catch {
		// An incomplete or excessively nested reply should still be readable.
		const fallback = document.createElement("p");
		fallback.className = "markdown-literal";
		fallback.textContent = text;
		template.content.replaceChildren(fallback);
	}
	container.replaceChildren(template.content);
}

function escapeHtml(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}
