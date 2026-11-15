// Attachment rules: the size limit, the MIME allowlist, safe names and the stored file extension.
import { basename, extname } from "node:path";

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const UPLOADS_DIR = "uploads";

const EXTENSIONS = new Map([
	["image/png", ".png"],
	["image/jpeg", ".jpg"],
	["image/gif", ".gif"],
	["image/webp", ".webp"],
	["image/heic", ".heic"],
	["image/heif", ".heif"],
	["image/svg+xml", ".svg"],
	["application/pdf", ".pdf"],
	["text/plain", ".txt"],
]);

/** Lower-cased MIME type without parameters. */
export function normalizeMime(raw: string | undefined): string {
	return (raw ?? "").split(";")[0].trim().toLowerCase();
}

/** Only images, PDFs and plain text are accepted. */
export function isAllowedMime(mime: string): boolean {
	return mime.startsWith("image/") || mime === "application/pdf" || mime === "text/plain";
}

/** Decodes the percent-encoded `x-filename` header, keeps only the base name and rejects empty names. */
export function decodeFilename(header: string | undefined): string | undefined {
	if (header === undefined) return undefined;
	let decoded: string;
	try {
		decoded = decodeURIComponent(header);
	} catch {
		return undefined;
	}
	const name = basename(decoded).replaceAll("\0", "").trim();
	return name.length === 0 ? undefined : name;
}

/** The extension used on disk, derived from the MIME type when known and from the original name otherwise. */
export function storedExtension(mime: string, filename: string): string {
	const known = EXTENSIONS.get(mime);
	if (known !== undefined) return known;
	const candidate = extname(filename).toLowerCase();
	return /^\.[a-z0-9]{1,8}$/.test(candidate) ? candidate : ".bin";
}

/** Human-readable file size for cards and confirmation messages. */
export function formatBytes(size: number): string {
	if (size < 1024) return `${size} B`;
	if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
	return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
