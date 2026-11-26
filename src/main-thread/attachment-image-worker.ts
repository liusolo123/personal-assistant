// Slices or resizes oversized images inside a bounded worker so WASM memory is reclaimed on exit.
import { parentPort, workerData } from "node:worker_threads";
import { crop, PhotonImage, resize, SamplingFilter } from "@silvia-odwyer/photon-node";

type Input = {
	bytes: Uint8Array;
	maxDimension: number;
	sliceHeight: number;
	overlap: number;
	maxSlices: number;
};

type Slice = { mimeType: "image/jpeg"; bytes: Uint8Array };

if (!parentPort) throw new Error("worker must run with a parent port");

const { bytes, maxDimension, sliceHeight, overlap, maxSlices } = workerData as Input;

try {
	const slices = processImage(bytes, maxDimension, sliceHeight, overlap, maxSlices);
	parentPort.postMessage({ kind: "ok", slices });
} catch (error) {
	parentPort.postMessage({
		kind: "error",
		message: error instanceof Error ? error.message : "图片预处理失败。",
	});
}

function processImage(
	input: Uint8Array,
	maxDim: number,
	targetSliceHeight: number,
	sliceOverlap: number,
	sliceLimit: number,
): Slice[] {
	let image = PhotonImage.new_from_byteslice(input);
	let resized = false;
	try {
		let width = image.get_width();
		let height = image.get_height();

		// Shrink width first if wider than maxDim, or shrink overall if vertical slicing would exceed sliceLimit.
		const maxTotalHeight = sliceLimit * targetSliceHeight - (sliceLimit - 1) * sliceOverlap;
		const widthScale = width > maxDim ? maxDim / width : 1;
		const heightScale = height * widthScale > maxTotalHeight ? maxTotalHeight / (height * widthScale) : 1;
		const scale = widthScale * heightScale;
		if (scale < 1) {
			const nextWidth = Math.max(1, Math.floor(width * scale));
			const nextHeight = Math.max(1, Math.floor(height * scale));
			const scaled = resize(image, nextWidth, nextHeight, SamplingFilter.Lanczos3);
			image.free();
			image = scaled;
			resized = true;
			width = image.get_width();
			height = image.get_height();
		}

		if (height <= maxDim) {
			return [{ mimeType: "image/jpeg", bytes: image.get_bytes_jpeg(88) }];
		}

		const step = Math.max(1, targetSliceHeight - sliceOverlap);
		const slices: Slice[] = [];
		for (let y = 0; y < height && slices.length < sliceLimit; y += step) {
			const y2 = Math.min(height, y + targetSliceHeight);
			const piece = crop(image, 0, y, width, y2);
			try {
				slices.push({ mimeType: "image/jpeg", bytes: piece.get_bytes_jpeg(88) });
			} finally {
				piece.free();
			}
			if (y2 >= height) break;
		}
		return slices;
	} finally {
		if (resized || image) {
			image.free();
		}
	}
}
