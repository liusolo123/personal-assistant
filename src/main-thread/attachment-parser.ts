// Runs document extraction in a bounded worker and returns source-labeled text, not executable content.
import { Worker } from "node:worker_threads";
import type { AttachmentFormat } from "./attachment-formats.ts";

export type DocumentPart = { source: string; text: string };
export type DocumentRead = { parts: DocumentPart[]; skipped: string[]; limited: boolean };
export type DocumentFormat = Exclude<AttachmentFormat, "png" | "jpeg" | "webp">;
type Result = { kind: "ok"; document: DocumentRead } | { kind: "error"; message: string };

export async function readDocument(
	format: DocumentFormat,
	bytes: Uint8Array,
	signal?: AbortSignal,
): Promise<DocumentRead> {
	signal?.throwIfAborted();
	const worker = new Worker(new URL("./attachment-parser-worker.ts", import.meta.url), {
		workerData: { format, bytes },
		env: {},
		resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 24, stackSizeMb: 4 },
	});
	return new Promise((resolve, reject) => {
		const abort = () => {
			void worker.terminate();
			reject(signal?.reason);
		};
		signal?.addEventListener("abort", abort, { once: true });
		const deadline = setTimeout(() => {
			void worker.terminate();
			reject(new Error("文档解析超时。"));
		}, 15_000);
		worker.once("message", (result: Result) => {
			clearTimeout(deadline);
			if (result.kind === "ok") resolve(result.document);
			else reject(new Error(result.message));
		});
		worker.once("error", () => {
			clearTimeout(deadline);
			reject(new Error("文档解析失败或超出资源上限。"));
		});
		worker.once("exit", () => {
			clearTimeout(deadline);
			signal?.removeEventListener("abort", abort);
			reject(new Error("未能提取文档内容。"));
		});
	});
}
