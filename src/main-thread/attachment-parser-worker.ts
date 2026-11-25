// Extracts page, sheet, slide, or section text in the attachment parser worker.
import { fileURLToPath } from "node:url";
import { parentPort, workerData } from "node:worker_threads";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { readOffice } from "./attachment-office.ts";
import type { DocumentFormat, DocumentPart, DocumentRead } from "./attachment-parser.ts";

const { format, bytes } = workerData as { format: DocumentFormat; bytes: Uint8Array };

try {
	const extracted =
		format === "pdf"
			? await readPdf(bytes)
			: {
					parts:
						format === "md"
							? readMarkdown(bytes)
							: await readOffice(format, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)),
					skipped: [],
					limited: false,
				};
	let remaining = 4_000_000;
	const document: DocumentRead = { ...extracted, parts: [] };
	for (const part of extracted.parts) {
		const text = part.text.trim();
		if (!text) continue;
		if (text.length > remaining) document.limited = true;
		if (remaining === 0) break;
		document.parts.push({ source: part.source.slice(0, 200), text: text.slice(0, remaining).toWellFormed() });
		remaining -= Math.min(remaining, text.length);
	}
	parentPort?.postMessage({ kind: "ok", document });
} catch (error) {
	// Parser diagnostics may contain document data; only send user-safe messages back.
	const message =
		error instanceof Error && /^(?:不支持含宏|Office 文件|Office XML|找不到 Word)/.test(error.message)
			? error.message
			: "无法解析文档，文件可能已加密、损坏或不符合所选格式。";
	parentPort?.postMessage({ kind: "error", message });
}

async function readPdf(data: Uint8Array): Promise<DocumentRead> {
	const root = new URL("./", import.meta.resolve("pdfjs-dist/package.json"));
	const loading = getDocument({
		data,
		cMapUrl: fileURLToPath(new URL("cmaps/", root)),
		standardFontDataUrl: fileURLToPath(new URL("standard_fonts/", root)),
		disableFontFace: true,
		useWasm: false,
		useSystemFonts: false,
		verbosity: 0,
	});
	try {
		const doc = await loading.promise;
		const count = Math.min(doc.numPages, 500);
		const parts: DocumentPart[] = [];
		const skipped: string[] = [];
		let chars = 0;
		for (let i = 1; i <= count; i++) {
			const page = await doc.getPage(i);
			const { items } = await page.getTextContent();
			const text = items
				.map((item) => ("str" in item ? `${item.str}${item.hasEOL ? "\n" : " "}` : ""))
				.join("")
				.trim();
			page.cleanup();
			const source = `第 ${i} 页`;
			if (text) parts.push({ source, text });
			else skipped.push(source);
			chars += text.length;
			if (chars > 4_000_000) return { parts, skipped, limited: true };
		}
		return { parts, skipped, limited: count !== doc.numPages };
	} finally {
		await loading.destroy();
	}
}

function readMarkdown(data: Uint8Array): DocumentPart[] {
	const input = new TextDecoder("utf-8", { fatal: true }).decode(data);
	const parts: DocumentPart[] = [];
	let source = "正文";
	let start = 1;
	let lines: string[] = [];
	function flush() {
		if (lines.length) parts.push({ source: `${source} · 第 ${start} 行起`, text: lines.join("\n") });
		lines = [];
	}
	for (const [index, line] of input.split(/\r?\n/).entries()) {
		const heading = /^#{1,6}\s+(.+)$/.exec(line);
		if (heading || lines.length === 40) {
			flush();
			start = index + 1;
			if (heading) source = heading[1].slice(0, 100);
		}
		lines.push(line);
	}
	flush();
	return parts;
}
