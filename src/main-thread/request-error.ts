// Classifies model failures and interruptions into fixed, sanitized user-facing reasons (ADR 0022).
export type RequestErrorCode =
	| "auth"
	| "rate_limit"
	| "timeout"
	| "context_limit"
	| "invalid_image"
	| "service"
	| "stopped"
	| "restarted";

const summaries: Record<RequestErrorCode, string> = {
	auth: "模型凭据无效或未配置，请检查服务端的模型凭据设置。",
	rate_limit: "模型服务当前限流，请稍后重试。",
	timeout: "模型连接超时或网络中断，请稍后重试。",
	context_limit: "请求内容超出模型上下文限制，可缩短内容或新开旁聊后重试。",
	invalid_image: "图片像素尺寸或格式超出模型限制，请裁剪或分多张图片后重试。",
	service: "模型服务返回异常，请稍后重试。",
	stopped: "已手动停止。",
	restarted: "服务重启导致回复中断。",
};

export function requestError(code: RequestErrorCode): { code: RequestErrorCode; summary: string } {
	return { code, summary: summaries[code] };
}

export function classifyFailure(raw: unknown): { code: RequestErrorCode; summary: string } {
	const text = extractMessage(raw);
	if (
		/\b(401|403)\b|invalid[_\s-]*api[_\s-]*key|unauthori[sz]ed|authentication|forbidden|no\s+api\s+key|missing\s+.*credential|no\s+configured\s+credential|no\s+model\s+selected|insufficient[_\s-]*(?:quota|balance)|billing|credit\s+balance/i.test(
			text,
		)
	) {
		return requestError("auth");
	}
	if (/\b429\b|rate[_\s-]*limit|too\s+many\s+requests|throttl/i.test(text)) {
		return requestError("rate_limit");
	}
	if (
		/image\s+is\s+too\s+large|image\s+dimensions?|at\s+most\s+\d+\s*pixels|unsupported\s+image|invalid\s+image|image\s+exceeds/i.test(
			text,
		)
	) {
		return requestError("invalid_image");
	}
	if (
		/context[_\s-]*(?:length|window|limit)|maximum\s+context|too\s+many\s+tokens|token\s+limit|prompt\s+is\s+too\s+long|max_tokens|payload\s+too\s+large|\b413\b/i.test(
			text,
		)
	) {
		return requestError("context_limit");
	}
	if (
		/timeout|timed\s*out|econnreset|econnrefused|enotfound|etimedout|epipe|socket\s+hang\s+up|network|fetch\s+failed|und_err_|connection\s+(?:reset|closed|refused|lost)/i.test(
			text,
		)
	) {
		return requestError("timeout");
	}
	return requestError("service");
}

function extractMessage(raw: unknown): string {
	if (typeof raw === "string") return raw;
	if (raw instanceof Error) {
		const cause = raw.cause instanceof Error ? raw.cause.message : typeof raw.cause === "string" ? raw.cause : "";
		return cause ? `${raw.message}\n${cause}` : raw.message;
	}
	return "";
}
