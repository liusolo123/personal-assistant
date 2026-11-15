// The deterministic scripted assistant: no model, no network, fixed reply text split into streamed chunks.
import { randomUUID } from "node:crypto";
import type { Scheduler } from "../clock.ts";
import type { Delays } from "../config.ts";
import type { EventHub } from "../events.ts";
import type { Store } from "../state/store.ts";
import type { Message } from "../state/types.ts";
import { formatBytes } from "../uploads.ts";

const REPLY_CHUNKS = 3;

const DEFAULT_REPLY = "收到。我看过了，这段对话会保留在这条线程里。你可以继续补充细节。";
const GOAL_REPLY = "收到训练记录。本周完成度已经更新，继续保持这个节奏。";
const BUILD_REPLY = "构建排查有进展，任务卡已经更新。";
const APPROVAL_TITLE = "请求推送 2 个提交到 main";
const APPROVAL_SCOPE = "fix/lockfile · +42 −7 · package-lock.json";
const GOAL_STEP = 7;

export type AssistantDeps = {
	store: Store;
	events: EventHub;
	scheduler: Scheduler;
	delays: Delays;
};

export class ScriptedAssistant {
	#store: Store;
	#events: EventHub;
	#scheduler: Scheduler;
	#delays: Delays;

	constructor(deps: AssistantDeps) {
		this.#store = deps.store;
		this.#events = deps.events;
		this.#scheduler = deps.scheduler;
		this.#delays = deps.delays;
	}

	/**
	 * Persists the user's message, publishes it immediately, advances the thread's goal when it has one, then streams
	 * a short reply. The reply is written only when its last chunk was sent, so a page that reloads mid-stream sees no
	 * half message.
	 */
	handleMessage(input: { threadId: string; text: string }): Message {
		const user = this.#store.appendMessage({
			threadId: input.threadId,
			role: "user",
			kind: "text",
			text: input.text,
		});
		this.#events.publish({ type: "message.created", message: user });

		const goal = this.#store.goalForThread(input.threadId);
		if (goal !== undefined) {
			const updated = this.#store.advanceGoal(goal.id, GOAL_STEP);
			if (updated !== undefined) this.#events.publish({ type: "goal.updated", goal: updated });
			this.#streamReply(input.threadId, GOAL_REPLY);
			return user;
		}

		const task = this.#store.taskForThread(input.threadId);
		if (task !== undefined && input.text.includes("构建")) {
			const updated = this.#store.advanceTask(task.id);
			if (updated === undefined) {
				this.#streamReply(input.threadId, DEFAULT_REPLY);
				return user;
			}
			this.#events.publish({ type: "task.updated", task: updated });
			this.#scheduleApproval(updated.id, input.threadId);
			this.#streamReply(input.threadId, BUILD_REPLY);
			return user;
		}

		this.#streamReply(input.threadId, DEFAULT_REPLY);
		return user;
	}

	#streamReply(threadId: string, text: string): void {
		const messageId = randomUUID();
		const chunks = splitIntoChunks(text, REPLY_CHUNKS);
		const sendChunk = (index: number): void => {
			if (index < chunks.length) {
				this.#events.publish({ type: "message.delta", threadId, messageId, index, delta: chunks[index] });
				this.#scheduler.after(this.#delays.delta, () => sendChunk(index + 1));
				return;
			}
			this.#persistReply(messageId, threadId, text);
		};
		this.#scheduler.after(this.#delays.reply, () => sendChunk(0));
	}

	#persistReply(id: string, threadId: string, text: string): void {
		// A reset (in this process or from the reset command) can remove the thread while chunks are still scheduled;
		// the reply is then obsolete and must not resurrect the deleted thread.
		if (this.#store.thread(threadId) === undefined) return;
		const message = this.#store.appendMessage({ id, threadId, role: "assistant", kind: "text", text });
		this.#events.publish({ type: "message.created", message });
	}

	/** Requests confirmation after the scripted worker delay, once per task. */
	#scheduleApproval(taskId: string, threadId: string): void {
		this.#scheduler.after(this.#delays.approval, () => {
			const task = this.#store.task(taskId);
			if (task === undefined || task.status !== "running") return;
			if (this.#store.pendingApprovalForTask(taskId) !== undefined) return;
			const waiting = this.#store.setTaskStatus(taskId, "waiting");
			if (waiting !== undefined) this.#events.publish({ type: "task.updated", task: waiting });
			const approval = this.#store.createApproval({
				taskId,
				threadId,
				title: APPROVAL_TITLE,
				scope: APPROVAL_SCOPE,
			});
			this.#events.publish({ type: "approval.requested", approval });
		});
	}

	/** Confirms an uploaded file without treating the upload as a user text message. */
	handleAttachment(input: { threadId: string; filename: string; size: number }): void {
		this.#streamReply(input.threadId, `收到文件：${input.filename}（${formatBytes(input.size)}），已经保存在本机。`);
	}
}

/** Splits text into at most `count` chunks without separating surrogate pairs. */
export function splitIntoChunks(text: string, count: number): string[] {
	const characters = Array.from(text);
	const size = Math.ceil(characters.length / count);
	const chunks: string[] = [];
	for (let start = 0; start < characters.length; start += size) {
		chunks.push(characters.slice(start, start + size).join(""));
	}
	return chunks;
}
