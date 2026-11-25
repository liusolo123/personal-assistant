// Defines the accepted chat attachment formats and upload boundaries.
export type AttachmentFormat = "png" | "jpeg" | "webp" | "pdf" | "docx" | "xlsx" | "pptx" | "md";
export type Attachment = { id: string; name: string; format: AttachmentFormat; size: number; deleted: boolean };

export const attachmentLimit = 50_000_000;
export const mimeTypes: Record<AttachmentFormat, string> = {
	png: "image/png",
	jpeg: "image/jpeg",
	webp: "image/webp",
	pdf: "application/pdf",
	docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	md: "text/markdown",
};

const extensions: ReadonlyMap<string, AttachmentFormat> = new Map([
	["png", "png"],
	["jpg", "jpeg"],
	["jpeg", "jpeg"],
	["webp", "webp"],
	["pdf", "pdf"],
	["docx", "docx"],
	["xlsx", "xlsx"],
	["pptx", "pptx"],
	["md", "md"],
]);

export function attachmentName(header: string | undefined): { name: string; format: AttachmentFormat } | undefined {
	if (!header) return;
	try {
		const name = decodeURIComponent(header).normalize("NFC").trim();
		const format = extensions.get(name.slice(name.lastIndexOf(".") + 1).toLowerCase());
		if (name.includes(".") && format && Buffer.byteLength(name) <= 255 && !/[\\/\p{Cc}\p{Cf}]/u.test(name))
			return { name, format };
	} catch {
		// The encoded name is supplied by the HTTP client.
	}
}

export function fileLimit(format: AttachmentFormat): number {
	return (mimeTypes[format].startsWith("image/") ? 5 : 20) * 1024 * 1024;
}

export function matchesFormat(format: AttachmentFormat, bytes: Buffer): boolean {
	if (!bytes.length) return false;
	switch (format) {
		case "png":
			return bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
		case "jpeg":
			return bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"));
		case "webp":
			return bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
		case "pdf":
			return bytes.toString("ascii", 0, 5) === "%PDF-";
		case "docx":
		case "xlsx":
		case "pptx":
			return bytes.subarray(0, 4).equals(Buffer.from("504b0304", "hex"));
		case "md":
			try {
				return !new TextDecoder("utf-8", { fatal: true }).decode(bytes).includes("\0");
			} catch {
				return false;
			}
	}
}
