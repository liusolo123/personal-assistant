// Shared chat HTTP helpers, formatting utilities, and session-scoped storage.
import { sessionPath, sessionToken } from "../shared/session.ts";
import type { PendingSubmission, RequestStatus, TrackerProposal } from "./types.ts";

export const statusLabels: Record<RequestStatus, string> = {
	received: "已接收",
	queued: "排队中",
	running: "正在回复",
	completed: "已完成",
	interrupted: "已中断",
	failed: "回复失败",
	sending: "正在发送",
	unconfirmed: "未确认接收",
};

export const ruleLabels: Record<"all" | "outdoor" | "treadmill", string> = {
	all: "所有跑步",
	outdoor: "只算户外跑",
	treadmill: "只算跑步机",
};

const builtinCategoryLabels: Record<string, string> = {
	run: "跑步",
	outdoor: "户外跑",
	treadmill: "跑步机",
	strength: "力量训练",
};

export function formatProposalRule(proposal: TrackerProposal): string {
	if (proposal.rule) return ruleLabels[proposal.rule];
	const cats = (proposal.categories ?? []).map((item) => builtinCategoryLabels[item] ?? item).join(" / ");
	if (proposal.metric === "weekly_sum") return `每周累计（${cats}${proposal.unit ? ` · ${proposal.unit}` : ""}）`;
	if (proposal.metric === "value_trend") return `数值趋势（${cats}${proposal.unit ? ` · ${proposal.unit}` : ""}）`;
	return `每周计次（${cats}）`;
}

export const timeFormat = new Intl.DateTimeFormat("zh-CN", {
	month: "numeric",
	day: "numeric",
	hour: "2-digit",
	minute: "2-digit",
});

export function newToken(): string {
	return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function threadApiPath(id: string): string {
	return id === "main" ? "/api/main" : `/api/threads/${id}`;
}

export function attachmentUrl(threadId: string, fileId: string): string {
	return sessionPath(`${threadApiPath(threadId)}/attachments/${encodeURIComponent(fileId)}`);
}

export function outputUrl(threadId: string, fileId: string, preview = false): string {
	return sessionPath(`${threadApiPath(threadId)}/outputs/${encodeURIComponent(fileId)}${preview ? "?preview=1" : ""}`);
}

export function formatFileSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function formatDuration(milliseconds: number): string {
	if (milliseconds < 60_000) return `用时 ${(milliseconds / 1000).toFixed(1)} 秒`;
	const seconds = Math.round(milliseconds / 1000);
	return `用时 ${Math.floor(seconds / 60)} 分 ${String(seconds % 60).padStart(2, "0")} 秒`;
}

function pendingKey(threadId: string): string {
	const token = sessionToken();
	if (token) return `main-chat-pending:${token}:${threadId}`;
	return threadId === "main" ? "main-chat-pending" : `main-chat-pending:${threadId}`;
}

export function readStoredPending(threadId: string): PendingSubmission | null {
	try {
		const raw = sessionStorage.getItem(pendingKey(threadId));
		if (!raw) return null;
		const parsed = JSON.parse(raw) as Partial<PendingSubmission>;
		if (
			typeof parsed.requestId === "string" &&
			typeof parsed.text === "string" &&
			Number.isFinite(parsed.receivedAt)
		) {
			return parsed as PendingSubmission;
		}
	} catch {
		// Ignore unavailable storage.
	}
	return null;
}

export function writeStoredPending(threadId: string, value: PendingSubmission | null): void {
	try {
		if (value) sessionStorage.setItem(pendingKey(threadId), JSON.stringify(value));
		else sessionStorage.removeItem(pendingKey(threadId));
	} catch {
		// Ignore unavailable storage.
	}
}

function activeThreadKey(): string {
	const token = sessionToken();
	return token ? `assistant-active-thread:${token}` : "assistant-active-thread";
}

export function readStoredThreadId(): string {
	try {
		const value = sessionStorage.getItem(activeThreadKey());
		if (value && (value === "main" || /^[0-9a-f-]{36}$/.test(value))) return value;
	} catch {
		// Ignore unavailable storage.
	}
	return "main";
}

export function writeStoredThreadId(threadId: string): void {
	try {
		if (threadId === "main") sessionStorage.removeItem(activeThreadKey());
		else sessionStorage.setItem(activeThreadKey(), threadId);
	} catch {
		// Ignore unavailable storage.
	}
}

export async function postJson(path: string, body: object): Promise<Response> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 12_000);
	try {
		return await fetch(sessionPath(path), {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
			signal: controller.signal,
		});
	} finally {
		clearTimeout(timer);
	}
}

const imageExtByMime: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
};

export function normalizeClipboardFile(file: File): File {
	const ext = imageExtByMime[file.type];
	if (!ext) return file;
	const generic = !file.name || /^image\.(png|jpe?g|webp)$/i.test(file.name);
	if (!generic) return file;
	const now = new Date();
	const stamp = [now.getHours(), now.getMinutes(), now.getSeconds()]
		.map((part) => String(part).padStart(2, "0"))
		.join("");
	return new File([file], `screenshot-${stamp}.${ext}`, { type: file.type, lastModified: file.lastModified });
}
