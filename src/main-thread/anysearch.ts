// Calls AnySearch and projects upstream responses to bounded search and page data.
import { Type } from "typebox";
import { Value } from "typebox/value";

export type SearchSource = { title: string; url: string; snippet: string };
type Failure = "auth" | "timeout" | "rate-limit" | "quota" | "upstream" | "stopped";
export type SearchResult = { kind: "sources"; sources: SearchSource[] } | { kind: "empty" } | { kind: Failure };
type PageResult = { kind: "page"; title: string; text: string; truncated: boolean } | { kind: "empty" | Failure };
export type WebSearch = (query: string, signal: AbortSignal) => Promise<SearchResult>;
export type VerticalDefinition = {
	tag: string;
	description: string;
	params: Record<string, { description: string; required: boolean }>;
};
export type SearchClient = {
	web: WebSearch;
	discover(
		domain: string,
		signal: AbortSignal,
	): Promise<{ kind: "definitions"; definitions: VerticalDefinition[] } | { kind: Failure }>;
	vertical(query: string, tag: string, params: Record<string, string>, signal: AbortSignal): Promise<SearchResult>;
	extract(url: string, signal: AbortSignal): Promise<PageResult>;
};

const sourceLimit = 5;
const bodyLimit = 256 * 1024;
const envelope = Type.Object({
	code: Type.Literal(0),
	data: Type.Object({ results: Type.Array(Type.Unknown()) }),
});
const sourceEntry = Type.Object({ title: Type.String(), url: Type.String(), snippet: Type.Optional(Type.String()) });
const pageEnvelope = Type.Object({
	code: Type.Literal(0),
	data: Type.Object({ url: Type.String(), title: Type.String(), content: Type.String() }),
});
const pageTextLimit = 8_000;
const searchTimeoutMs = 30_000;
const pageTimeoutMs = 35_000;

export function configuredSearch(env: NodeJS.ProcessEnv): SearchClient | undefined {
	const key = env.ANYSEARCH_API_KEY?.trim();
	if (env.ASSISTANT_WEB_SEARCH !== "1" || !key || !/^[\x21-\x7e]+$/.test(key)) return;
	return anySearch(key, "https://api.anysearch.com", searchTimeoutMs, pageTimeoutMs);
}

export function anySearch(key: string, baseUrl: string, timeoutMs: number, extractTimeoutMs = timeoutMs): SearchClient {
	async function call<T extends { kind: string }>(
		type: "web" | "directory" | "vertical" | "extract",
		url: string | URL,
		signal: AbortSignal,
		parse: (body: unknown) => T,
		body?: object,
	): Promise<T | { kind: Failure }> {
		const started = performance.now();
		const response = await requestJson(url, key, signal, type === "extract" ? extractTimeoutMs : timeoutMs, body);
		const result = response.kind === "json" ? parse(response.body) : { kind: response.kind };
		console.info("assistant: search", {
			type,
			elapsedMs: Math.round(performance.now() - started),
			error: ["sources", "empty", "definitions", "page"].includes(result.kind) ? null : result.kind,
			...(response.kind === "timeout" ? response.diagnostic : {}),
		});
		return result;
	}
	const endpoint = new URL("/v1/search", baseUrl);
	const extraction = new URL("/v1/extract", baseUrl);
	return {
		web: (query, signal) => call("web", endpoint, signal, parseResponse, { query, max_results: sourceLimit }),
		discover: (domain, signal) => {
			const url = new URL("/v1/sub-domains", baseUrl);
			url.searchParams.set("domain", domain);
			return call("directory", url, signal, (body) => {
				const definitions = parseDefinitions(body, domain);
				return definitions ? { kind: "definitions" as const, definitions } : { kind: "upstream" as const };
			});
		},
		vertical: (query, tag, params, signal) =>
			call("vertical", endpoint, signal, parseResponse, { query, tag, params, max_results: sourceLimit }),
		extract: (url, signal) => call("extract", extraction, signal, (body) => parsePage(body, url), { url }),
	};
}

function parsePage(body: unknown, url: string): PageResult {
	if (!Value.Check(pageEnvelope, body) || body.data.url !== url) return { kind: "upstream" };
	const text = body.data.content.trim();
	if (!text) return { kind: "empty" };
	return {
		kind: "page",
		title: body.data.title.trim().slice(0, 160).toWellFormed(),
		text: text.slice(0, pageTextLimit).toWellFormed(),
		truncated: text.length > pageTextLimit || text.endsWith("...(content truncated)"),
	};
}

async function readResponse(response: Response): Promise<unknown> {
	const reader = response.body?.getReader();
	if (!reader) return;
	try {
		const chunks: Uint8Array[] = [];
		let size = 0;
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			size += chunk.value.byteLength;
			if (size > bodyLimit) {
				await reader.cancel();
				return;
			}
			chunks.push(chunk.value);
		}
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
	} finally {
		reader.releaseLock();
	}
}

function parseResponse(body: unknown): SearchResult {
	// Only the documented envelope crosses from the upstream response into the adapter.
	if (!Value.Check(envelope, body)) return { kind: "upstream" };
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	for (const entry of body.data.results) {
		if (!Value.Check(sourceEntry, entry) || entry.url.length > 2048) continue;
		const url = URL.parse(entry.url);
		if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password || seen.has(url.href))
			continue;
		const title = (entry.title.trim() || url.hostname).slice(0, 160).toWellFormed();
		const snippet = entry.snippet?.trim().slice(0, 600).toWellFormed() ?? "";
		seen.add(url.href);
		sources.push({ title, url: url.href, snippet });
		if (sources.length === sourceLimit) break;
	}
	return sources.length ? { kind: "sources", sources } : { kind: "empty" };
}

type JsonResponse =
	| { kind: "json"; body: unknown }
	| { kind: Exclude<Failure, "timeout"> }
	| { kind: "timeout"; diagnostic: { timeoutSource: "local" } | { timeoutSource: "upstream"; status: 408 | 504 } };

async function requestJson(
	input: string | URL,
	key: string,
	signal: AbortSignal,
	timeoutMs: number,
	body?: object,
): Promise<JsonResponse> {
	const timeout = AbortSignal.timeout(timeoutMs);
	try {
		const response = await fetch(input, {
			method: body ? "POST" : "GET",
			headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/json" } : {}) },
			...(body ? { body: JSON.stringify(body) } : {}),
			redirect: "error",
			signal: AbortSignal.any([signal, timeout]),
		});
		if (!response.ok) {
			const { status } = response;
			await response.body?.cancel();
			if (status === 408 || status === 504)
				return { kind: "timeout", diagnostic: { timeoutSource: "upstream", status } };
			return { kind: errorKind(status) };
		}
		return { kind: "json", body: await readResponse(response) };
	} catch {
		if (signal.aborted) return { kind: "stopped" };
		if (timeout.aborted) return { kind: "timeout", diagnostic: { timeoutSource: "local" } };
		return { kind: "upstream" };
	}
}

const parameter = Type.Object({ description: Type.String(), required: Type.Boolean() });
const capability = Type.Object({
	sub_domain: Type.String(),
	description: Type.String(),
	params: Type.Optional(Type.Record(Type.String(), parameter)),
});
const domainEntry = Type.Object({ domain: Type.String(), sub_domains: Type.Array(Type.Unknown()) });

function parseDefinitions(body: unknown, requestedDomain: string): VerticalDefinition[] | undefined {
	if (
		!Value.Check(
			Type.Object({ code: Type.Literal(0), data: Type.Object({ domains: Type.Array(Type.Unknown()) }) }),
			body,
		)
	)
		return;
	const definitions: VerticalDefinition[] = [];
	for (const domain of body.data.domains) {
		if (!Value.Check(domainEntry, domain) || domain.domain !== requestedDomain) continue;
		for (const item of domain.sub_domains) {
			if (
				!Value.Check(capability, item) ||
				!item.sub_domain.startsWith(`${requestedDomain}.`) ||
				!/^[a-z][a-z0-9_]{0,39}\.[a-z][a-z0-9_]{0,39}$/.test(item.sub_domain)
			)
				continue;
			const entries = Object.entries(item.params ?? {});
			if (
				entries.length > 24 ||
				entries.some(
					([name, { description }]) => !/^[a-z][a-z0-9_]{0,39}$/i.test(name) || description.length > 2000,
				)
			)
				continue;
			const params = Object.fromEntries(
				entries.map(([name, { description, required }]) => [name, { description, required }]),
			);
			definitions.push({ tag: item.sub_domain, description: item.description.slice(0, 600).toWellFormed(), params });
			if (definitions.length === 20) return definitions;
		}
	}
	return definitions;
}

function errorKind(status: number): Exclude<Failure, "timeout"> {
	if (status === 401 || status === 403) return "auth";
	if (status === 402) return "quota";
	if (status === 429) return "rate-limit";
	return "upstream";
}
