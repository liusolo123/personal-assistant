// Defines the accepted assistant output file formats, limits, and filename normalization.

export type OutputFormat = "md" | "html" | "pdf";
export type OutputSourceFormat = "markdown" | "typst";
export type OutputFile = {
	id: string;
	name: string;
	format: OutputFormat;
	size: number;
	deleted: boolean;
};

export const outputFileLimit = 15 * 1024 * 1024;
export const maxOutputsPerRequest = 5;

export const outputMimeTypes: Record<OutputFormat, string> = {
	md: "text/markdown; charset=utf-8",
	html: "text/html; charset=utf-8",
	pdf: "application/pdf",
};

const disallowedExtensions = new Set([
	"md",
	"markdown",
	"html",
	"htm",
	"pdf",
	"txt",
	"doc",
	"docx",
	"xls",
	"xlsx",
	"ppt",
	"pptx",
	"png",
	"jpg",
	"jpeg",
	"webp",
	"gif",
	"svg",
	"js",
	"mjs",
	"cjs",
	"ts",
	"css",
	"json",
	"xml",
	"yaml",
	"yml",
	"csv",
	"zip",
	"tar",
	"gz",
	"exe",
	"sh",
	"bat",
	"ps1",
	"py",
]);

/** Validates and normalizes an output filename, appending or verifying the format extension. */
export function normalizeOutputFilename(raw: string, format: OutputFormat): string | undefined {
	if (!raw.isWellFormed()) return;
	const name = raw.normalize("NFC").trim();
	if (!name || name === "." || name === ".." || name.startsWith(".")) return;
	if (/[\\/\p{Cc}\p{Cf}]/u.test(name)) return;
	const dot = name.lastIndexOf(".");
	let normalized = name;
	if (dot > 0) {
		const ext = name.slice(dot + 1).toLowerCase();
		if (ext === format) {
			normalized = `${name.slice(0, dot)}.${format}`;
		} else if (disallowedExtensions.has(ext)) {
			return;
		} else {
			normalized = `${name}.${format}`;
		}
	} else {
		normalized = `${name}.${format}`;
	}
	if (Buffer.byteLength(normalized) > 255) return;
	return normalized;
}

/** Deduplicates a filename within the same turn by appending " (2)", " (3)", etc. */
export function deduplicateOutputFilename(name: string, existingNames: Iterable<string>): string {
	const existing = new Set(Array.from(existingNames, (item) => item.toLowerCase()));
	if (!existing.has(name.toLowerCase())) return name;
	const dot = name.lastIndexOf(".");
	const stem = dot > 0 ? name.slice(0, dot) : name;
	const ext = dot > 0 ? name.slice(dot) : "";
	for (let index = 2; index < 10_000; index++) {
		const candidate = `${stem} (${index})${ext}`;
		if (!existing.has(candidate.toLowerCase())) return candidate;
	}
	return `${stem} (${Date.now()})${ext}`;
}

/** Validates UTF-8 text output (md/html) or %PDF- magic header (pdf). */
export function isValidOutputBytes(format: OutputFormat, bytes: Buffer): boolean {
	if (!bytes.length || bytes.byteLength > outputFileLimit) return false;
	if (format === "pdf") return bytes.toString("ascii", 0, 5) === "%PDF-";
	try {
		return !new TextDecoder("utf-8", { fatal: true }).decode(bytes).includes("\0");
	} catch {
		return false;
	}
}
