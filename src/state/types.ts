// Domain shapes shared by the store, the gateway and the SSE contract.

/** A thread is the main conversation or a side conversation. */
export type ThreadKind = "main" | "side";

export type MessageRole = "user" | "assistant" | "system";

/**
 * `text` is a normal bubble, `pointer` is a muted inline notice and `attachment` is a message that
 * carries an uploaded file.
 */
export type MessageKind = "text" | "pointer" | "attachment";

export type Thread = {
	id: string;
	kind: ThreadKind;
	title: string;
	subtitle: string;
	position: number;
	createdAt: number;
};

export type Message = {
	id: string;
	seq: number;
	threadId: string;
	role: MessageRole;
	kind: MessageKind;
	text: string;
	createdAt: number;
};

export type GoalStatus = "active";

/** A goal belongs to one thread; its card is rendered only in that thread. */
export type Goal = {
	id: string;
	threadId: string;
	title: string;
	weekLabel: string;
	status: GoalStatus;
	/** Weekly completion, always 0–100. */
	progress: number;
	deltaLabel: string;
	nextCheck: string;
	plan: string;
};

/** An uploaded file, owned by one message. The bytes live in `uploads/`; `size` is in bytes. */
export type Attachment = {
	id: string;
	messageId: string;
	filename: string;
	mime: string;
	size: number;
	createdAt: number;
};

export type TaskStatus = "running" | "waiting" | "completed" | "cancelled";

export type TaskStepState = "done" | "running" | "pending";

export type TaskStep = {
	id: string;
	position: number;
	title: string;
	state: TaskStepState;
};

/** A task belongs to one thread and advances through its steps. */
export type Task = {
	id: string;
	threadId: string;
	title: string;
	status: TaskStatus;
	workerLabel: string;
	createdAt: number;
	steps: TaskStep[];
};

export type ApprovalStatus = "pending" | "confirmed" | "declined";

/** A confirmation request for one task action; resolving it also resolves the task. */
export type Approval = {
	id: string;
	taskId: string;
	threadId: string;
	/** The action being confirmed. */
	title: string;
	/** What the action would touch. */
	scope: string;
	status: ApprovalStatus;
	createdAt: number;
	resolvedAt: number | null;
};

/** Everything a page needs for a full render; the same object is sent by `GET /api/state` and by SSE `snapshot`. */
export type State = {
	threads: Thread[];
	messages: Message[];
	goals: Goal[];
	attachments: Attachment[];
	tasks: Task[];
	approvals: Approval[];
};
