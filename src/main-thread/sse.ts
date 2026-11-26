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
			const tasks = directory.subscribeToTasks(() => send("tasks", {}));
			const notifications = directory.subscribeToNotifications(() => {
				if (directory.proactive) send("notifications", directory.proactive.notificationSummary());
			});
			return () => {
				threads();
				goals();
				models();
				tasks();
				notifications();
			};
		},
		authorized,
	);
}

function stream(
	response: ServerResponse,
	type: string,
	snapshot: object,
	subscribe: (send: (type: string, data: object) => void) => () => void,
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
	send(type, snapshot);
	const unsubscribe = subscribe(send);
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
