// Reads the supported text-bearing parts of an Office Open XML archive without running Office.
import { posix } from "node:path";
import { SaxesParser, type SaxesTagNS } from "saxes";
import { fromBufferPromise } from "yauzl";
import type { DocumentPart } from "./attachment-parser.ts";

type Element = { name: string; attrs: SaxesTagNS["attributes"]; text: string; children: Element[] };
const maxExpandedBytes = 80 * 1024 * 1024;

export async function readOffice(format: "docx" | "xlsx" | "pptx", bytes: Buffer): Promise<DocumentPart[]> {
	const zip = await fromBufferPromise(bytes, { lazyEntries: true, autoClose: false });
	const parts = new Map<string, Buffer>();
	const root = { docx: "word/", xlsx: "xl/", pptx: "ppt/" }[format];
	let expanded = 0;
	try {
		if (zip.entryCount > 10_000) throw new Error("Office 文件项目过多。");
		for await (const entry of zip.eachEntry()) {
			if (/vbaProject\.bin$/i.test(entry.fileName)) throw new Error("不支持含宏的 Office 文件。");
			if (
				entry.fileName !== "[Content_Types].xml" &&
				(!entry.fileName.startsWith(root) || !/\.(?:xml|rels)$/.test(entry.fileName))
			)
				continue;
			expanded += entry.uncompressedSize;
			if (expanded > maxExpandedBytes || parts.has(entry.fileName))
				throw new Error("Office 文件展开后过大或包含重复项目。");
			const chunks: Buffer[] = [];
			for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk as Buffer);
			parts.set(entry.fileName, Buffer.concat(chunks));
		}
	} finally {
		zip.close();
	}
	if (parts.get("[Content_Types].xml")?.includes("macroEnabled")) throw new Error("不支持含宏的 Office 文件。");
	if (format === "docx") {
		const body = descendants(xml(parts.get("word/document.xml")), "body")[0];
		if (!body) throw new Error("找不到 Word 正文。");
		let heading = "正文";
		return descendants(body, "p").flatMap((paragraph, index) => {
			const text = collectText(paragraph);
			if (!text) return [];
			if (/heading|标题/i.test(attribute(descendants(paragraph, "pStyle")[0], "val") ?? "")) heading = text;
			return [{ source: `${heading.slice(0, 100)} · 段落 ${index + 1}`, text }];
		});
	}
	if (format === "xlsx") {
		const workbook = xml(parts.get("xl/workbook.xml"));
		const links = relationships(parts, "xl", "workbook.xml");
		const strings = parts.has("xl/sharedStrings.xml")
			? descendants(xml(parts.get("xl/sharedStrings.xml")), "si").map(collectText)
			: [];
		return descendants(workbook, "sheet").flatMap((sheet) => {
			const path = links.get(attribute(sheet, "id") ?? "");
			if (!path) return [];
			return descendants(xml(parts.get(path)), "row").flatMap((row) => {
				const cells = descendants(row, "c").flatMap((cell) => {
					const type = attribute(cell, "t");
					const value = descendants(cell, "v")[0]?.text ?? "";
					const text = type === "s" ? strings[Number(value)] : type === "inlineStr" ? collectText(cell) : value;
					return text ? [`${attribute(cell, "r") ?? ""}: ${text}`] : [];
				});
				return cells.length
					? [
							{
								source: `工作表 ${attribute(sheet, "name") ?? ""} · 第 ${attribute(row, "r") ?? "?"} 行`,
								text: cells.join(" | "),
							},
						]
					: [];
			});
		});
	}
	const presentation = xml(parts.get("ppt/presentation.xml"));
	const links = relationships(parts, "ppt", "presentation.xml");
	return descendants(presentation, "sldId").flatMap((slide, index) => {
		const path = links.get(
			Object.values(slide.attrs).find(({ local, prefix }) => local === "id" && prefix)?.value ?? "",
		);
		if (!path) return [];
		return [
			{
				source: `幻灯片 ${index + 1}`,
				text: descendants(xml(parts.get(path)), "p")
					.map(collectText)
					.join("\n"),
			},
		];
	});
}

function xml(bytes: Buffer | undefined): Element {
	if (!bytes) throw new Error("Office 文件缺少必需的内容。");
	const stack: Element[] = [{ name: "", attrs: {}, text: "", children: [] }];
	const root = stack[0];
	const parser = new SaxesParser({ xmlns: true });
	parser.on("doctype", () => {
		throw new Error("Office XML 不允许文档类型声明。");
	});
	parser.on("opentag", (tag) => {
		if (stack.length > 100) throw new Error("Office XML 嵌套过深。");
		const node = { name: tag.local, attrs: tag.attributes, text: "", children: [] };
		stack.at(-1)?.children.push(node);
		stack.push(node);
	});
	parser.on("text", (text) => {
		const node = stack.at(-1);
		if (node) node.text += text;
	});
	parser.on("closetag", () => {
		stack.pop();
	});
	parser.write(new TextDecoder("utf-8", { fatal: true }).decode(bytes)).close();
	return root;
}

function attribute(node: Element | undefined, name: string): string | undefined {
	return node && Object.values(node.attrs).find(({ local }) => local === name)?.value;
}

function descendants(node: Element, name: string): Element[] {
	const results: Element[] = [];
	function walk(item: Element): void {
		if (item.name === name) results.push(item);
		else for (const child of item.children) walk(child);
	}
	walk(node);
	return results;
}

function collectText(node: Element): string {
	return descendants(node, "t")
		.map(({ text }) => text)
		.join("");
}

function relationships(parts: Map<string, Buffer>, root: string, name: string): Map<string, string> {
	const source = xml(parts.get(`${root}/_rels/${name}.rels`));
	return new Map(
		descendants(source, "Relationship").flatMap((relation) => {
			const id = attribute(relation, "Id");
			const target = attribute(relation, "Target");
			if (!id || !target || attribute(relation, "TargetMode") === "External") return [];
			const path = target.startsWith("/") ? posix.normalize(target).slice(1) : posix.join(root, target);
			return path.startsWith(`${root}/`) ? [[id, path]] : [];
		}),
	);
}
