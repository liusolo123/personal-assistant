declare global {
	function webSessionPath(path: string): string;
	function checkWebSession(): void;
	var webSessionEnded: boolean | undefined;
}

export function sessionToken(): string | undefined {
	return document.querySelector<HTMLMetaElement>('meta[name="assistant-session"]')?.content || undefined;
}

export function sessionPath(path: string): string {
	return typeof globalThis.webSessionPath === "function" ? globalThis.webSessionPath(path) : path;
}

export function triggerSessionCheck(): void {
	if (typeof globalThis.checkWebSession === "function") globalThis.checkWebSession();
}

export function isSessionEnded(): boolean {
	return Boolean(globalThis.webSessionEnded);
}

export type ApiResponse<T> = { ok: boolean; status: number; data: T };

export async function apiRequest<T>(
	path: string,
	body?: object,
	method: "GET" | "POST" | "PUT" | "DELETE" = body === undefined ? "GET" : "POST",
): Promise<ApiResponse<T>> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 12_000);
	const init: RequestInit = { method, signal: controller.signal };
	if (body !== undefined) {
		init.headers = { "Content-Type": "application/json" };
		init.body = JSON.stringify(body);
	}
	try {
		const response = await fetch(sessionPath(path), init).catch(() => {
			throw new Error("未收到服务器回执，请检查连接后重试。");
		});
		const data = (await response.json().catch(() => ({}))) as T;
		return { ok: response.ok, status: response.status, data };
	} finally {
		clearTimeout(timer);
	}
}

export async function apiProbe<T>(path: string, body?: object): Promise<ApiResponse<T>> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 20_000);
	const init: RequestInit = {
		method: "POST",
		signal: controller.signal,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body ?? {}),
	};
	try {
		const response = await fetch(sessionPath(path), init).catch(() => {
			throw new Error("未收到服务器回执，请检查连接后重试。");
		});
		const data = (await response.json().catch(() => ({}))) as T;
		return { ok: response.ok, status: response.status, data };
	} finally {
		clearTimeout(timer);
	}
}
