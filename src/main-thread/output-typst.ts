// Converts Markdown to Typst markup and compiles PDFs via an isolated Typst CLI process.
import { execFile } from "node:child_process";
import { accessSync, constants, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { marked, type Token, type Tokens } from "marked";
import { isValidOutputBytes, type OutputSourceFormat, outputFileLimit } from "./output-formats.ts";

export type TypstConfig = {
	bin?: string;
	fontDir?: string;
	timeoutMs?: number;
};

const defaultTimeoutMs = 15_000;
let compileQueue: Promise<void> = Promise.resolve();

/** Escapes special Typst markup characters inside text content. */
function escapeTypst(text: string): string {
	return text
		.replaceAll("\\", "\\\\")
		.replaceAll("#", "\\#")
		.replaceAll("$", "\\$")
		.replaceAll("@", "\\@")
		.replaceAll("<", "\\<")
		.replaceAll(">", "\\>")
		.replaceAll("*", "\\*")
		.replaceAll("_", "\\_")
		.replaceAll("`", "\\`")
		.replaceAll("[", "\\[")
		.replaceAll("]", "\\]");
}

function renderInline(tokens: readonly Token[] | undefined): string {
	if (!tokens?.length) return "";
	let out = "";
	for (const token of tokens) {
		switch (token.type) {
			case "text": {
				const textToken = token as Tokens.Text;
				out += textToken.tokens ? renderInline(textToken.tokens) : escapeTypst(textToken.text);
				break;
			}
			case "strong":
				out += `#strong[${renderInline((token as Tokens.Strong).tokens)}]`;
				break;
			case "em":
				out += `#emph[${renderInline((token as Tokens.Em).tokens)}]`;
				break;
			case "del":
				out += `#strike[${renderInline((token as Tokens.Del).tokens)}]`;
				break;
			case "codespan":
				out += `#raw(${JSON.stringify((token as Tokens.Codespan).text)})`;
				break;
			case "br":
				out += " \\\n";
				break;
			case "escape":
				out += escapeTypst((token as Tokens.Escape).text);
				break;
			case "link": {
				const link = token as Tokens.Link;
				const label = renderInline(link.tokens) || escapeTypst(link.href);
				if (/^(?:https?:|mailto:)/i.test(link.href)) {
					out += `#link(${JSON.stringify(link.href)})[${label}]`;
				} else {
					out += label;
				}
				break;
			}
			case "image": {
				const image = token as Tokens.Image;
				out += escapeTypst(`[图片: ${image.text || image.href}]`);
				break;
			}
			case "html":
				out += escapeTypst((token as Tokens.HTML).text);
				break;
			default:
				if ("raw" in token && typeof token.raw === "string") out += escapeTypst(token.raw);
				break;
		}
	}
	return out;
}

function renderList(list: Tokens.List, indent = ""): string {
	const lines: string[] = [];
	const start = typeof list.start === "number" && list.start > 1 ? list.start : undefined;
	if (list.ordered && start !== undefined) {
		const items = list.items.map((item) => `[${renderListItemBody(item, `${indent}  `)}]`).join("");
		return `${indent}#enum(start: ${start})${items}\n\n`;
	}
	const marker = list.ordered ? "+" : "-";
	for (const item of list.items) {
		const body = renderListItemBody(item, `${indent}  `);
		lines.push(`${indent}${marker} ${body}`);
	}
	return `${lines.join("\n")}\n\n`;
}

function renderListItemBody(item: Tokens.ListItem, childIndent: string): string {
	const prefix = item.task ? (item.checked ? "\\[x\\] " : "\\[ \\] ") : "";
	const parts: string[] = [];
	for (const token of item.tokens) {
		if (token.type === "list") {
			parts.push(`\n${renderList(token as Tokens.List, childIndent).trimEnd()}`);
		} else if (token.type === "text") {
			const textToken = token as Tokens.Text;
			parts.push(textToken.tokens ? renderInline(textToken.tokens) : escapeTypst(textToken.text));
		} else if (token.type === "paragraph") {
			parts.push(renderInline((token as Tokens.Paragraph).tokens));
		} else {
			parts.push(renderBlocks([token]).trimEnd());
		}
	}
	return `${prefix}${parts.join(" ").trim()}`;
}

function renderTable(table: Tokens.Table): string {
	const cols = table.header.length;
	if (!cols) return "";
	const align = table.align.map((item) => (item === "center" ? "center" : item === "right" ? "right" : "left"));
	const headerCells = table.header.map((cell) => `table.cell[#strong[${renderInline(cell.tokens)}]]`);
	const bodyCells = table.rows.flatMap((row) => row.map((cell) => `[${renderInline(cell.tokens)}]`));
	return `#table(\n  columns: ${cols},\n  align: (${align.join(", ")}),\n  stroke: 0.5pt + luma(210),\n  inset: 6pt,\n  ${[...headerCells, ...bodyCells].join(", ")}\n)\n\n`;
}

function renderBlocks(tokens: readonly Token[]): string {
	let out = "";
	for (const token of tokens) {
		switch (token.type) {
			case "space":
				break;
			case "heading": {
				const heading = token as Tokens.Heading;
				const eq = "=".repeat(Math.min(6, Math.max(1, heading.depth)));
				out += `${eq} ${renderInline(heading.tokens)}\n\n`;
				break;
			}
			case "paragraph":
				out += `${renderInline((token as Tokens.Paragraph).tokens)}\n\n`;
				break;
			case "code": {
				const code = token as Tokens.Code;
				const lang = code.lang?.trim() ? `lang: ${JSON.stringify(code.lang.trim())}, ` : "";
				out += `#raw(block: true, ${lang}${JSON.stringify(code.text)})\n\n`;
				break;
			}
			case "blockquote": {
				const quote = token as Tokens.Blockquote;
				out += `#quote(block: true)[\n${renderBlocks(quote.tokens).trim()}\n]\n\n`;
				break;
			}
			case "list":
				out += renderList(token as Tokens.List);
				break;
			case "table":
				out += renderTable(token as Tokens.Table);
				break;
			case "hr":
				out += "#line(length: 100%, stroke: 0.5pt + luma(200))\n\n";
				break;
			case "html":
				out += `${escapeTypst((token as Tokens.HTML).text)}\n\n`;
				break;
			case "text": {
				const textToken = token as Tokens.Text;
				out += `${textToken.tokens ? renderInline(textToken.tokens) : escapeTypst(textToken.text)}\n\n`;
				break;
			}
			default:
				if ("raw" in token && typeof token.raw === "string" && token.raw.trim()) {
					out += `${escapeTypst(token.raw.trim())}\n\n`;
				}
				break;
		}
	}
	return out;
}

/** Converts Markdown into a self-contained A4 Chinese Typst document. */
export function markdownToTypst(markdown: string): string {
	const tokens = marked.lexer(markdown);
	const body = renderBlocks(tokens).trim();
	return `#set page(paper: "a4", margin: (x: 20mm, y: 22mm), numbering: "1 / 1")
#set text(
  font: ("Noto Sans CJK SC", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "WenQuanYi Zen Hei", "WenQuanYi Micro Hei", "Noto Sans", "DejaVu Sans"),
  size: 10.5pt,
  lang: "zh",
)
#set par(leading: 0.72em, spacing: 0.9em, justify: false)
#set heading(numbering: none)
#show raw.where(block: true): set block(fill: luma(246), inset: 8pt, radius: 4pt, width: 100%)
#show quote.where(block: true): set block(stroke: (left: 2pt + luma(180)), inset: (left: 10pt, y: 4pt))

${body}
`;
}

export function resolveTypstConfig(overrides?: TypstConfig): TypstConfig {
	return {
		bin: overrides?.bin !== undefined ? overrides.bin : process.env.ASSISTANT_TYPST_BIN?.trim() || undefined,
		fontDir:
			overrides?.fontDir !== undefined
				? overrides.fontDir
				: process.env.ASSISTANT_TYPST_FONT_DIR?.trim() || undefined,
		timeoutMs: overrides?.timeoutMs ?? defaultTimeoutMs,
	};
}

/** Compiles Markdown or Typst source into PDF bytes under a serial lock and isolated temp directory. */
export async function compilePdf(
	source: string,
	sourceFormat: OutputSourceFormat,
	config?: TypstConfig,
	signal?: AbortSignal,
): Promise<{ ok: true; bytes: Buffer } | { ok: false; error: string }> {
	const resolved = resolveTypstConfig(config);
	if (!resolved.bin) {
		return {
			ok: false,
			error: "当前运行环境未配置 Typst，无法将文本编译为 PDF。你可以改为导出 Markdown (.md) 或 HTML (.html)，或在工作区生成 PDF 后发布。",
		};
	}
	try {
		accessSync(resolved.bin, constants.X_OK);
	} catch {
		return {
			ok: false,
			error: "Typst 编译器当前不可用，无法将文本编译为 PDF。",
		};
	}
	const typstSource = sourceFormat === "typst" ? source : markdownToTypst(source);
	const bin = resolved.bin;
	const fontDir = resolved.fontDir;
	const timeoutMs = resolved.timeoutMs ?? defaultTimeoutMs;

	let result!: { ok: true; bytes: Buffer } | { ok: false; error: string };
	const run = compileQueue.then(async () => {
		if (signal?.aborted) {
			result = { ok: false, error: "已停止生成 PDF。" };
			return;
		}
		const workDir = mkdtempSync(join(tmpdir(), "assistant-typst-"));
		const inputPath = join(workDir, "input.typ");
		const outputPath = join(workDir, "output.pdf");
		try {
			writeFileSync(inputPath, typstSource, { encoding: "utf8", mode: 0o600 });
			const args = ["compile", "--root", workDir];
			if (fontDir) args.push("--font-path", fontDir);
			args.push(inputPath, outputPath);

			const outcome = await new Promise<{ ok: true } | { ok: false; error: string }>((resolve) => {
				execFile(
					bin,
					args,
					{ timeout: timeoutMs, maxBuffer: 1024 * 1024, killSignal: "SIGKILL", signal },
					(error, _stdout, stderr) => {
						if (!error) {
							resolve({ ok: true });
							return;
						}
						if (signal?.aborted) {
							resolve({ ok: false, error: "已停止生成 PDF。" });
							return;
						}
						const timedOut = "killed" in error && error.killed && error.signal === "SIGKILL";
						if (timedOut) {
							resolve({ ok: false, error: "Typst 编译超时，请精简内容或分段后重试。" });
							return;
						}
						const detail = sanitizeTypstError(stderr || error.message, workDir, bin);
						resolve({
							ok: false,
							error: detail ? `Typst 编译失败：${detail}` : "Typst 编译失败，请检查源码语法。",
						});
					},
				);
			});
			if (!outcome.ok) {
				result = outcome;
				return;
			}
			const bytes = readFileSync(outputPath);
			if (bytes.byteLength > outputFileLimit) {
				result = { ok: false, error: "生成的 PDF 超过单文件 15 MiB 上限，请精简内容后重试。" };
				return;
			}
			if (!isValidOutputBytes("pdf", bytes)) {
				result = { ok: false, error: "Typst 未生成有效的 PDF 文件。" };
				return;
			}
			result = { ok: true, bytes };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			result = { ok: false, error: `Typst 编译失败：${sanitizeTypstError(message, workDir, bin)}` };
		} finally {
			rmSync(workDir, { recursive: true, force: true });
		}
	});
	compileQueue = run.catch(() => {});
	await run;
	return result;
}

function sanitizeTypstError(raw: string, workDir: string, bin: string): string {
	return raw
		.replaceAll(workDir, "<work>")
		.replaceAll(bin, "typst")
		.replace(/(?:\/[A-Za-z0-9._-]+){2,}/g, "<path>")
		.replace(/[A-Za-z]:\\[^\s]+/g, "<path>")
		.trim()
		.slice(0, 800);
}
