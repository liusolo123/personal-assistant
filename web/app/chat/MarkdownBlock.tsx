import { memo, useEffect, useLayoutEffect, useRef } from "react";
import { renderReplyMarkdown } from "./markdown.ts";

type MarkdownBlockProps = {
	text: string;
};

export const MarkdownBlock = memo(function MarkdownBlock({ text }: MarkdownBlockProps) {
	const ref = useRef<HTMLDivElement>(null);

	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		renderReplyMarkdown(el, text);
	}, [text]);

	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		const onClick = (event: MouseEvent) => {
			const target = event.target;
			if (!(target instanceof HTMLButtonElement) || !target.classList.contains("code-copy-btn")) return;
			const code = target.closest(".code-block-shell")?.querySelector("pre code, pre")?.textContent ?? "";
			if (!code || !navigator.clipboard) return;
			void navigator.clipboard.writeText(code).then(() => {
				target.textContent = "已复制";
				setTimeout(() => {
					if (target.isConnected) target.textContent = "复制代码";
				}, 1500);
			});
		};
		el.addEventListener("click", onClick);
		return () => el.removeEventListener("click", onClick);
	}, []);

	return <div ref={ref} className="reply-markdown" />;
});
