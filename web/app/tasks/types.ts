export type JobSchedule =
	| { kind: "once"; runAt: string }
	| { kind: "daily"; time: string }
	| { kind: "weekly"; weekdays: number[]; time: string }
	| { kind: "monthly"; dayOfMonth: number; time: string };

export type JobMode = "agent_run" | "direct_reminder";
export type JobStatus = "active" | "paused" | "completed";
export type RunTrigger = "scheduled" | "catch_up" | "manual";
export type RunStatus = "running" | "succeeded" | "failed" | "skipped";

export type ScheduledJobItem = {
	id: string;
	title: string;
	mode: JobMode;
	status: JobStatus;
	schedule: JobSchedule;
	scheduleText: string;
	prompt: string | null;
	reminderText: string | null;
	nextRunAt: number | null;
	lastRunAt: number | null;
	lastStatus: Exclude<RunStatus, "running"> | null;
	running: boolean;
	createdAt: number;
	updatedAt: number;
};

export type JobRunItem = {
	id: string;
	jobId: string;
	trigger: RunTrigger;
	scheduledFor: number | null;
	status: RunStatus;
	attempts: number;
	startedAt: number;
	finishedAt: number | null;
	durationMs: number | null;
	errorSummary: string | null;
	messageRequestId: string | null;
};

export type TasksSnapshot = {
	timeZone: string;
	activeLimit: number;
	jobs: ScheduledJobItem[];
};
