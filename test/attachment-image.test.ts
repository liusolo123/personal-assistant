// Verifies oversized image slicing/resizing and image-limit error classification.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PhotonImage } from "@silvia-odwyer/photon-node";
import { prepareModelImages, readImageDimensions } from "../src/main-thread/attachment-image.ts";
import { classifyFailure } from "../src/main-thread/request-error.ts";

function makeJpeg(width: number, height: number): Uint8Array {
	const pixels = new Uint8Array(width * height * 4);
	pixels.fill(200);
	const img = new PhotonImage(pixels, width, height);
	try {
		return img.get_bytes_jpeg(80);
	} finally {
		img.free();
	}
}

describe("image preprocessing for model limits", () => {
	test("passes normal-sized images through unchanged", async () => {
		const bytes = makeJpeg(800, 600);
		assert.deepEqual(readImageDimensions("jpeg", bytes), { width: 800, height: 600 });
		const prepared = await prepareModelImages("jpeg", bytes);
		assert.equal(prepared.transformed, false);
		assert.equal(prepared.images.length, 1);
		assert.equal(prepared.images[0].mimeType, "image/jpeg");
		assert.equal(prepared.images[0].bytes, bytes);
	});

	test("slices tall screenshots vertically without shrinking width", async () => {
		const bytes = makeJpeg(600, 9000);
		assert.deepEqual(readImageDimensions("jpeg", bytes), { width: 600, height: 9000 });
		const prepared = await prepareModelImages("jpeg", bytes);
		assert.equal(prepared.transformed, true);
		assert.equal(prepared.images.length, 3);
		for (const slice of prepared.images) {
			assert.equal(slice.mimeType, "image/jpeg");
			const dims = readImageDimensions("jpeg", slice.bytes);
			assert(dims);
			assert.equal(dims.width, 600);
			assert(dims.height > 0 && dims.height <= 3600);
		}
	});

	test("resizes overly wide images within max dimension", async () => {
		const bytes = makeJpeg(4800, 1200);
		const prepared = await prepareModelImages("jpeg", bytes);
		assert.equal(prepared.transformed, true);
		assert.equal(prepared.images.length, 1);
		const dims = readImageDimensions("jpeg", prepared.images[0].bytes);
		assert(dims);
		assert(dims.width <= 4096 && dims.height <= 4096);
	});
});

describe("invalid_image failure classification", () => {
	test("classifies upstream pixel-dimension 400 errors as invalid_image", () => {
		const raw =
			'400: {"message":".messages[46].content[4]: The image is too large to process: its width and height must each be at most 8192 pixels.","type":"invalid_request_error"}';
		const classified = classifyFailure(raw);
		assert.equal(classified.code, "invalid_image");
		assert.match(classified.summary, /图片像素尺寸/);
	});
});
