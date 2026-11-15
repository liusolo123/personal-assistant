// Server-sent events over a plain HTTP response: each event is a named SSE event whose data is the JSON envelope.
import type { ServerResponse } from "node:http";
import type { EventHub, GatewayEvent } from "../events.ts";
import type { State } from "../state/types.ts";

const HEARTBEAT_MS = 15_000;

/** Sends the snapshot first, then every published event until the client disconnects. */
export function openEventStream(response: ServerResponse, hub: EventHub, state: State): void {
	response.writeHead(200, {
		"content-type": "text/event-stream; charset=utf-8",
		"cache-control": "no-cache, no-transform",
		connection: "keep-alive",
		"x-accel-buffering": "no",
	});
	response.flushHeaders();

	const write = (event: GatewayEvent): void => {
		if (response.writableEnded || response.destroyed) return;
		response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
	};
	const unsubscribe = hub.subscribe(write);
	const heartbeat = setInterval(() => {
		if (!response.writableEnded && !response.destroyed) response.write(": keep-alive\n\n");
	}, HEARTBEAT_MS);
	heartbeat.unref();

	response.on("close", () => {
		clearInterval(heartbeat);
		unsubscribe();
	});

	hub.send(write, { type: "snapshot", state });
}
