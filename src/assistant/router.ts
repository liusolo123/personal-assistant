// Thread routing: `/运动` sends the rest of the message to the sport side thread and leaves a pointer behind.
import type { Store } from "../state/store.ts";
import type { Thread } from "../state/types.ts";

const SPORT_PREFIX = "/运动";
const SPORT_TITLE = "运动";
const SPORT_SUBTITLE = "周三 · 腿部 + 核心";
const POINTER_PREVIEW = 20;

export type PointerPlan = {
	threadId: string;
	text: string;
};

export type RouteTarget = {
	/** Thread that receives the message body. */
	threadId: string;
	/** Message text after removing the routing prefix. */
	text: string;
	/** A short notice for the thread the user typed in, when routing moved the message elsewhere. */
	pointer?: PointerPlan;
};

export type RouteOutcome =
	| { ok: true; target: RouteTarget }
	| { ok: false; code: "empty_routed_text"; message: string };

/** Resolves where a typed message goes: the requested thread by default, the sport thread after `/运动`. */
export function resolveRoute(store: Store, origin: Thread, text: string): RouteOutcome {
	if (!text.startsWith(SPORT_PREFIX)) {
		return { ok: true, target: { threadId: origin.id, text } };
	}
	const body = text.slice(SPORT_PREFIX.length).trim();
	if (body.length === 0) {
		return { ok: false, code: "empty_routed_text", message: `${SPORT_PREFIX} 后面需要内容。` };
	}
	const sport =
		store.sideThread(SPORT_TITLE) ??
		store.createThread({ kind: "side", title: SPORT_TITLE, subtitle: SPORT_SUBTITLE });
	if (origin.id === sport.id) return { ok: true, target: { threadId: sport.id, text: body } };
	return {
		ok: true,
		target: {
			threadId: sport.id,
			text: body,
			pointer: { threadId: origin.id, text: `已转到运动：${preview(body)}` },
		},
	};
}

function preview(text: string): string {
	return text.length > POINTER_PREVIEW ? `${text.slice(0, POINTER_PREVIEW)}…` : text;
}
