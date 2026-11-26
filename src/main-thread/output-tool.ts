// Defines the export_file tool for generating or publishing assistant output files.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	isValidOutputBytes,
	maxOutputsPerRequest,
	normalizeOutputFilename,
	type OutputFile,
	type OutputFormat,
	outputFileLimit,
} from "./output-formats.ts";
import type { OutputStore } from "./output-store.ts";
import { compilePdf, type TypstConfig } from "./output-typst.ts";

export type OutputAccess = {
	requestId: string;
	signal: AbortSignal;
	onCreated?: (file: OutputFile) => void;
};

export type OutputToolOptions = {
	store: () => Promise<OutputStore>;
	access: () => Promise<OutputAccess | undefined>;
	workspaceDir?: string;
	typst?: TypstConfig;
};

function toolError(text: string) {
	return { content: [{ type: "text" as const, text }], isError: true, details: undefined };
}

function readWorkspaceFile(workspaceDir: string, workspacePath: string, format: OutputFormat): Buffer | string {
	if (!workspacePath || workspacePath.includes("\0") || isAbsolute(workspacePath)) {
		return "workspacePath 必须是工作区内的相对路径。";
	}
	if (!existsSync(workspaceDir)) return "工作区目录尚不存在。";
	const realWorkspace = realpathSync(workspaceDir);
	const candidate = resolve(realWorkspace, workspacePath);
	if (candidate !== realWorkspace && !candidate.startsWith(`${realWorkspace}${sep}`)) {
		return "workspacePath 不能超出当前会话工作区目录。";
	}
	let realTarget: string;
	try {
		realTarget = realpathSync(candidate);
	} catch {
		return "工作区中找不到指定文件。";
	}
	if (realTarget === realWorkspace || !realTarget.startsWith(`${realWorkspace}${sep}`)) {
		return "workspacePath 不能通过符号链接指向工作区外部。";
	}
	const stats = statSync(realTarget);
	if (!stats.isFile()) return "workspacePath 必须指向普通文件。";
	if (stats.size === 0) return "工作区文件为空，无法发布。";
	if (stats.size > outputFileLimit) return "文件超过单文件 15 MiB 上限。";
	const bytes = readFileSync(realTarget);
	if (!isValidOutputBytes(format, bytes)) {
		return format === "pdf"
			? "工作区文件不是有效的 PDF（缺少 %PDF- 文件头）。"
			: "工作区文件包含非法编码或 NUL 字节，无法发布。";
	}
	return bytes;
}

export function outputTool(options: OutputToolOptions) {
	return defineTool({
		name: "export_file",
		label: "产出文件",
		description:
			"为当前回复生成或从 /workspace 发布可供用户下载（及 HTML 沙箱预览）的独立文件（pdf/html/md）。仅在用户明确要求导出，或任务天然适合以文件形式交付时调用；普通问答不要调用。单文件上限 15 MiB，单轮最多 5 个文件。",
		parameters: Type.Object({
			filename: Type.String({
				minLength: 1,
				maxLength: 255,
				description: "目标文件名（不含路径分隔符），可省略或匹配对应格式后缀（.md / .html / .pdf）。",
			}),
			format: Type.Union([Type.Literal("md"), Type.Literal("html"), Type.Literal("pdf")], {
				description: "目标文件格式：md、html 或 pdf。",
			}),
			content: Type.Optional(
				Type.String({
					description:
						"直接生成时的 UTF-8 文本内容（md 原文、单文件自包含 html、或用于生成 pdf 的 markdown/typst 源码）。与 workspacePath 二选一。",
				}),
			),
			workspacePath: Type.Optional(
				Type.String({
					description: "仅当会话启用 /workspace 时可用，指定工作区内待发布的相对文件路径。与 content 二选一。",
				}),
			),
			sourceFormat: Type.Optional(
				Type.Union([Type.Literal("markdown"), Type.Literal("typst")], {
					description: "仅 format 为 pdf 且传入 content 时有效，默认 markdown；需要精细排版时可传 typst。",
				}),
			),
		}),
		async execute(_id, args, signal) {
			const access = await options.access();
			if (!access || signal?.aborted || access.signal.aborted) {
				return toolError("当前没有正在进行的回复请求，无法产出文件。");
			}
			const hasContent = args.content !== undefined;
			const hasWorkspacePath = args.workspacePath !== undefined;
			if (hasContent === hasWorkspacePath) {
				return toolError("请二选一提供 content 或 workspacePath。");
			}
			if (args.sourceFormat !== undefined && (args.format !== "pdf" || !hasContent)) {
				return toolError("sourceFormat 仅在 format 为 pdf 且提供 content 时可用。");
			}
			const filename = normalizeOutputFilename(args.filename, args.format);
			if (!filename) {
				return toolError(`文件名不合法或扩展名与目标格式 .${args.format} 不匹配。`);
			}

			let bytes: Buffer;
			if (args.workspacePath !== undefined) {
				if (!options.workspaceDir) {
					return toolError("当前会话未启用沙箱工作区，无法从 workspacePath 发布文件。");
				}
				const loaded = readWorkspaceFile(options.workspaceDir, args.workspacePath, args.format);
				if (typeof loaded === "string") return toolError(loaded);
				bytes = loaded;
			} else {
				const text = args.content ?? "";
				if (!text.trim() || !text.isWellFormed() || text.includes("\0")) {
					return toolError("文件内容为空或包含非法字符。");
				}
				const rawBytes = Buffer.from(text, "utf8");
				if (rawBytes.byteLength > outputFileLimit) {
					return toolError("文件超过单文件 15 MiB 上限。");
				}
				if (args.format === "pdf") {
					const compiled = await compilePdf(
						text,
						args.sourceFormat ?? "markdown",
						options.typst,
						AbortSignal.any(signal ? [signal, access.signal] : [access.signal]),
					);
					if (!compiled.ok) return toolError(compiled.error);
					bytes = compiled.bytes;
				} else {
					bytes = rawBytes;
				}
			}

			const store = await options.store();
			const created = store.create({
				requestId: access.requestId,
				name: filename,
				format: args.format,
				bytes,
			});
			if (created.kind === "limit") {
				return toolError(`单轮回复最多只能产出 ${maxOutputsPerRequest} 个文件。`);
			}
			access.onCreated?.(created.file);
			return {
				content: [
					{
						type: "text",
						text: `已产出文件：${created.file.name}（${created.file.format.toUpperCase()}，${created.file.size} 字节）。`,
					},
				],
				details: undefined,
			};
		},
	});
}
