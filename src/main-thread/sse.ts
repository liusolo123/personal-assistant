// Sends a fresh snapshot on every connection, followed by live request updates.
import type { ServerResponse } from "node:http";
import type { MainThread } from "./main-thread.ts";
import type { ThreadDirectory } from "./thread-directory.ts";

export function streamMainThread(thread: MainThread, response: ServerResponse, authorized?: () => boolean): void {
	const snapshot = thread.liveSnapshot();
	stream(response, "snapshot", snapshot, (send) => thread.subscribe(({ type, data }) => send(type, data)), authorized);
}

export function streamDirectory(
	directory: ThreadDirectory | undefined,
	response: ServerResponse,
	authorized?: () => boolean,
): void {
	stream(
		response,
		"directory",
		directory?.list() ?? [{ id: "main", title: "主会话", state: "active" }],
		(send) => {
			if (!directory) return () => {};
			const threads = directory.subscribe(() => send("directory", directory.list()));
			const goals = directory.subscribeToGoalProposals(() => send("goal-proposals", {}));
			const models = directory.subscribeToModels(() => {
				if (directory.models) send("models", directory.models.publicState());
			});
			const persona = directory.subscribeToPersona(() => {
				if (directory.persona) send("persona", directory.persona.snapshot());
			});
			const tasks = directory.subscribeToTasks(() => send("tasks", {}));
			const notifications = directory.subscribeToNotifications(() => {
				if (directory.proactive) send("notifications", directory.proactive.notificationSummary());
			});
			return () => {
				threads();
				goals();
				models();
				persona();
				tasks();
				notifications();
			};
		},
		authorized,
	);
}

export function streamClientEvents(
	directory: ThreadDirectory | undefined,
	response: ServerResponse,
	options: { afterNotificationSeq?: number; authorized?: () => boolean } = {},
): void {
	const summary = directory?.proactive?.notificationSummary() ?? { unreadTotal: 0, byThread: {}, items: [] };
	const latestNotificationSeq = directory?.proactive?.latestNotificationSeq() ?? 0;
	const ready = {
		serverTime: Date.now(),
		latestNotificationSeq,
		unreadTotal: summary.unreadTotal,
		byThread: summary.byThread,
		threads: directory?.list() ?? [{ id: "main", title: "主会话", state: "active" }],
		models: directory?.models?.publicState() ?? { defaultModelKey: null, models: [] },
		persona: directory?.persona?.snapshot() ?? null,
	};
	stream(
		response,
		"ready",
		ready,
		(send, sendWithId) => {
			if (!directory) return () => {};
			let lastSentSeq = options.afterNotificationSeq ?? latestNotificationSeq;
			const emitNotification = (notification: { seq: number }) => {
				if (notification.seq <= lastSentSeq) return;
				lastSentSeq = notification.seq;
				sendWithId("notification", notification, String(notification.seq));
			};
			if (options.afterNotificationSeq !== undefined && directory.proactive) {
				for (const item of directory.proactive.listNotificationsAfter(options.afterNotificationSeq)) {
					emitNotification(item);
				}
			}
			const added = directory.subscribeToNotificationAdded(emitNotification);
			const notifications = directory.subscribeToNotifications(() => {
				if (directory.proactive) send("notifications_summary", directory.proactive.notificationSummary());
			});
			const threads = directory.subscribe(() => send("directory", directory.list()));
			const tasks = directory.subscribeToTasks(() => send("tasks", {}));
			const models = directory.subscribeToModels(() => {
				if (directory.models) send("models", directory.models.publicState());
			});
			const persona = directory.subscribeToPersona(() => {
				if (directory.persona) send("persona", directory.persona.snapshot());
			});
			return () => {
				added();
				notifications();
				threads();
				tasks();
				models();
				persona();
			};
		},
		options.authorized,
	);
}

function stream(
	response: ServerResponse,
	type: string,
	snapshot: object,
	subscribe: (
		send: (type: string, data: object) => void,
		sendWithId: (type: string, data: object, id: string) => void,
	) => () => void,
	authorized: (() => boolean) | undefined,
): void {
	if (authorized && !authorized()) {
		response.writeHead(401).end();
		return;
	}
	response.writeHead(200, {
		"Content-Type": "text/event-stream; charset=utf-8",
		"Cache-Control": "no-store, no-transform",
		"X-Accel-Buffering": "no",
	});
	const send = (type: string, data: object) => write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
	const sendWithId = (type: string, data: object, id: string) =>
		write(`id: ${id}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
	send(type, snapshot);
	const unsubscribe = subscribe(send, sendWithId);
	const heartbeat = setInterval(() => write(": heartbeat\n\n"), 15_000);
	response.once("close", () => {
		clearInterval(heartbeat);
		unsubscribe();
	});

	function write(frame: string): void {
		if (response.writableEnded || response.destroyed) return;
		// Drop a stalled connection rather than buffering an unbounded reply. Reconnection gets a fresh snapshot.
		if ((authorized && !authorized()) || response.writableLength > 1024 * 1024) response.destroy();
		else response.write(frame);
	}
}
