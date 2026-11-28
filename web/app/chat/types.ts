export type ThreadState = "active" | "archived" | "proposed";

export type ThreadRow = {
	id: string;
	title: string;
	state: ThreadState;
	sourceId?: string;
	requestId?: string;
	busy?: boolean;
	updatedAt?: number;
};

export type RequestStatus =
	| "received"
	| "queued"
	| "running"
	| "completed"
	| "interrupted"
	| "failed"
	| "sending"
	| "unconfirmed";

export type ReplyPart = {
	id: string;
	text: string;
};

export type InsertionItem = {
	insertId?: string;
	text: string;
	status: "pending" | "delivered" | "interrupted";
	afterReplies: number | null;
};

export type HistoryAttachment = {
	id: string;
	name: string;
	format: string;
	size: number;
	deleted?: boolean;
};

export type OutputFileFormat = "md" | "html" | "pdf";

export type OutputFileItem = {
	id: string;
	name: string;
	format: OutputFileFormat;
	size: number;
	deleted?: boolean;
};

export type ProactiveMessageMeta = {
	kind: "scheduled_report" | "manual_test_run" | "direct_reminder" | "scheduled_failure";
	jobId: string;
	jobTitle: string;
	runId: string;
};

export type NotificationSummary = {
	unreadTotal: number;
	byThread: Record<string, number>;
};

export type ChatRequest = {
	seq?: number;
	requestId: string;
	status: RequestStatus;
	receivedAt: number;
	durationMs?: number;
	modelName?: string;
	errorCode?: string;
	errorSummary?: string;
	proactive?: ProactiveMessageMeta;
	displayKind?: "persona_onboarding";
	user: { id?: string | null; text: string | null };
	replies: ReplyPart[];
	insertions?: InsertionItem[];
	attachments?: HistoryAttachment[];
	outputs?: OutputFileItem[];
};

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type PublicModelOption = {
	modelKey: string;
	displayName: string;
	supportsImages: boolean;
	reasoning: boolean;
	supportedThinkingLevels: ThinkingLevel[];
	defaultThinkingLevel: ThinkingLevel;
	isDefault: boolean;
};

export type PublicModelsState = {
	defaultModelKey: string | null;
	models: PublicModelOption[];
};

export type ThreadModelSelection = {
	selectedModelKey: string | null;
	selectedThinkingLevel: ThinkingLevel | null;
	effectiveModelKey: string | null;
	effectiveThinkingLevel: ThinkingLevel;
	fallbackApplied: boolean;
};

export type PersonaFields = {
	userAddress: string;
	assistantName: string;
	stylePresets: string[];
	styleNotes: string;
	basePersona: string;
};

export type PersonaDraftStatus = "pending" | "confirmed" | "superseded" | "cancelled";

/** Why a draft stopped being pending; `null` while pending or after confirmation. */
export type PersonaDraftReason = "manual_save" | "replaced" | "cancelled" | null;

export type PersonaDraft = {
	id: string;
	threadId: string;
	requestId: string | null;
	fields: PersonaFields;
	keepDefault: boolean;
	status: PersonaDraftStatus;
	reason: PersonaDraftReason;
	createdAt: number;
	resolvedAt: number | null;
};

export type PersonaSnapshot = PersonaFields & {
	initialized: boolean;
	version: number;
	updatedAt: number | null;
	presets: { id: string; label: string }[];
	limits: Record<"userAddress" | "assistantName" | "stylePresets" | "styleNotes" | "basePersona", number>;
	defaultAssistantName: string;
	drafts: PersonaDraft[];
};

export type ThreadSnapshot = {
	requests: ChatRequest[];
	hasMore?: boolean;
	oldestSeq?: number | null;
	draft?: { requestId: string; text: string } | null;
	activity?: { requestId: string; label: string } | null;
	stopping?: string | null;
	insertionTarget?: string | null;
	modelSelection?: ThreadModelSelection;
};

export type TrackerProposal = {
	id: string;
	requestId: string;
	trackerId: string | null;
	name: string;
	metric?: "weekly_count" | "weekly_sum" | "value_trend";
	rule: "all" | "outdoor" | "treadmill" | null;
	categories?: string[];
	unit?: string | null;
	state: "pending" | "accepted" | "declined" | "stale";
	legacyScope?: 0 | 1;
};

export type PendingSubmission = {
	requestId: string;
	text: string;
	receivedAt: number;
	attachmentDigest?: string;
	attachmentCount?: number;
};

export type StagedFileItem = {
	id: string;
	file: File;
	state: "selected" | "uploading" | "uploaded" | "failed";
	error?: string;
};

export type FileDraft = {
	id: string;
	items: StagedFileItem[];
	removed: string[];
	sending: boolean;
};
