// Renders untrusted assistant Markdown without executing HTML or loading remote media.
import { Marked } from "marked";

const markdown = new Marked({
	gfm: true,
	breaks: true,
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
		// Only Markdown's own formatting tags survive the overrides above.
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
