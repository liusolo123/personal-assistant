// Inspects image dimensions cheaply and slices/resizes oversized images in a bounded worker before sending to models.
import { Worker } from "node:worker_threads";
import { type AttachmentFormat, mimeTypes } from "./attachment-formats.ts";

export type ImageFormat = Extract<AttachmentFormat, "png" | "jpeg" | "webp">;
export type PreparedImage = { mimeType: string; bytes: Uint8Array };
export type PreparedImages = { images: PreparedImage[]; transformed: boolean };
type WorkerResult = { kind: "ok"; slices: PreparedImage[] } | { kind: "error"; message: string };

export const maxModelImageDimension = 4096;
const defaultSliceHeight = 3600;
const defaultOverlap = 120;
const defaultMaxSlices = 8;
const maxDecodePixels = 40_000_000;

export function readImageDimensions(
	format: ImageFormat,
	bytes: Uint8Array,
): { width: number; height: number } | undefined {
	if (format === "png") return pngDimensions(bytes);
	if (format === "jpeg") return jpegDimensions(bytes);
	return webpDimensions(bytes);
}

export async function prepareModelImages(
	format: ImageFormat,
	bytes: Uint8Array,
	signal?: AbortSignal,
	options: { maxDimension?: number; sliceHeight?: number; overlap?: number; maxSlices?: number } = {},
): Promise<PreparedImages> {
	signal?.throwIfAborted();
	const maxDimension = options.maxDimension ?? maxModelImageDimension;
	const dims = readImageDimensions(format, bytes);
	if (!dims || (dims.width <= maxDimension && dims.height <= maxDimension)) {
		return { images: [{ mimeType: mimeTypes[format], bytes }], transformed: false };
	}
	if (dims.width * dims.height > maxDecodePixels) {
		throw new Error("图片像素总量过大，请裁剪后分多张发送。");
	}
	const slices = await runImageWorker(
		{
			bytes,
			maxDimension,
			sliceHeight: options.sliceHeight ?? defaultSliceHeight,
			overlap: options.overlap ?? defaultOverlap,
			maxSlices: options.maxSlices ?? defaultMaxSlices,
		},
		signal,
	);
	return { images: slices, transformed: true };
}

function runImageWorker(
	workerData: { bytes: Uint8Array; maxDimension: number; sliceHeight: number; overlap: number; maxSlices: number },
	signal?: AbortSignal,
): Promise<PreparedImage[]> {
	signal?.throwIfAborted();
	const worker = new Worker(new URL("./attachment-image-worker.ts", import.meta.url), {
		workerData,
		env: {},
		resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 24, stackSizeMb: 4 },
	});
	return new Promise((resolve, reject) => {
		let settled = false;
		const finish = (cb: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(deadline);
			signal?.removeEventListener("abort", abort);
			void worker.terminate();
			cb();
		};
		const abort = () => finish(() => reject(signal?.reason));
		signal?.addEventListener("abort", abort, { once: true });
		const deadline = setTimeout(() => finish(() => reject(new Error("图片预处理超时。"))), 15_000);
		worker.once("message", (result: WorkerResult) => {
			finish(() => {
				if (result.kind === "ok") resolve(result.slices);
				else reject(new Error(result.message));
			});
		});
		worker.once("error", () => finish(() => reject(new Error("图片预处理失败或超出资源上限。"))));
		worker.once("exit", () => finish(() => reject(new Error("图片预处理意外中止。"))));
	});
}

function pngDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
	if (bytes.length < 24) return;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const width = view.getUint32(16, false);
	const height = view.getUint32(20, false);
	return width > 0 && height > 0 ? { width, height } : undefined;
}

function jpegDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
	if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return;
	let offset = 2;
	while (offset + 4 <= bytes.length) {
		if (bytes[offset] !== 0xff) break;
		while (offset < bytes.length && bytes[offset] === 0xff) offset++;
		if (offset >= bytes.length) break;
		const marker = bytes[offset++];
		if (marker === 0xd9 || marker === 0xda) break;
		if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
		if (offset + 2 > bytes.length) break;
		const length = (bytes[offset] << 8) | bytes[offset + 1];
		if (length < 2 || offset + length > bytes.length) break;
		const isSof =
			(marker >= 0xc0 && marker <= 0xc3) ||
			(marker >= 0xc5 && marker <= 0xc7) ||
			(marker >= 0xc9 && marker <= 0xcb) ||
			(marker >= 0xcd && marker <= 0xcf);
		if (isSof && length >= 7) {
			const height = (bytes[offset + 3] << 8) | bytes[offset + 4];
			const width = (bytes[offset + 5] << 8) | bytes[offset + 6];
			return width > 0 && height > 0 ? { width, height } : undefined;
		}
		offset += length;
	}
}

function webpDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
	if (bytes.length < 30) return;
	const chunk = Buffer.from(bytes.subarray(12, 16)).toString("ascii");
	if (chunk === "VP8X") {
		const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
		const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
		return width > 0 && height > 0 ? { width, height } : undefined;
	}
	if (chunk === "VP8 " && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
		const width = (bytes[26] | (bytes[27] << 8)) & 0x3fff;
		const height = (bytes[28] | (bytes[29] << 8)) & 0x3fff;
		return width > 0 && height > 0 ? { width, height } : undefined;
	}
	if (chunk === "VP8L" && bytes[20] === 0x2f) {
		const bits = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24);
		const width = (bits & 0x3fff) + 1;
		const height = ((bits >>> 14) & 0x3fff) + 1;
		return width > 0 && height > 0 ? { width, height } : undefined;
	}
}
