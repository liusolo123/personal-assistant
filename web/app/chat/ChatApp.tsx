import {
	type FormEvent,
	type RefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { sessionPath, triggerSessionCheck } from "../shared/session.ts";
import {
	attachmentUrl,
	newToken,
	outputUrl,
	postJson,
	readStoredPending,
	readStoredThreadId,
	statusLabels,
	threadApiPath,
	writeStoredPending,
	writeStoredThreadId,
} from "./api.ts";
import {
	ChatDialogs,
	type DeleteOutputTargetState,
	type DeleteTargetState,
	type OutputPreviewState,
	type ResendTargetState,
	type ThreadDialogState,
} from "./ChatDialogs.tsx";
import { Composer } from "./Composer.tsx";
import { MessageList } from "./MessageList.tsx";
import { PersonaPanel, type PersonaSaveResult } from "./PersonaPanel.tsx";
import type {
	ChatRequest,
	FileDraft,
	HistoryAttachment,
	NotificationSummary,
	PendingSubmission,
	PersonaDraft,
	PersonaFields,
	PersonaSnapshot,
	PublicModelsState,
	RequestStatus,
	StagedFileItem,
	ThinkingLevel,
	ThreadModelSelection,
	ThreadRow,
	ThreadSnapshot,
	TrackerProposal,
} from "./types.ts";

export type ChatCommands = {
	openThreadDialog: (action: "create" | "continue" | "rename", title: string, initial?: string) => void;
	archiveThread: (threadId?: string) => void;
	switchThread: (id: string, title?: string) => void;
	openPersona: () => void;
};

export type ChatSidebarState = {
	threads: ThreadRow[];
	currentId: string;
	currentTitle: string;
	archived: boolean;
	continueDisabled: boolean;
	panelNotice: string;
	connectionState: "connecting" | "online" | "retrying";
};

const noPersonaPresets: { id: string; label: string }[] = [];
const noPersonaDrafts: PersonaDraft[] = [];

/** Keep the newest snapshot when an in-flight response lands after a newer event. */
function latestPersona(current: PersonaSnapshot | null, next: PersonaSnapshot): PersonaSnapshot {
	return current && current.version > next.version ? current : next;
}

type ChatAppProps = {
	active: boolean;
	commandsRef: RefObject<ChatCommands | null>;
	onStateChange: (state: ChatSidebarState) => void;
	onNavigateChat: () => void;
	onDismissDrawer: () => void;
	onNotificationsChange?: (summary: NotificationSummary) => void;
	onTasksChange?: () => void;
};

export function ChatApp({
	active,
	commandsRef,
	onStateChange,
	onNavigateChat,
	onDismissDrawer,
	onNotificationsChange,
	onTasksChange,
}: ChatAppProps) {
	const [threads, setThreads] = useState<ThreadRow[]>([{ id: "main", title: "主会话", state: "active" }]);
	const [currentId, setCurrentId] = useState<string>(readStoredThreadId);
	const [fallbackTitle, setFallbackTitle] = useState("主会话");

	const [ready, setReady] = useState(false);
	const [connectionState, setConnectionState] = useState<"connecting" | "online" | "retrying">("connecting");
	const [requests, setRequests] = useState<ChatRequest[]>([]);
	const [hasMore, setHasMore] = useState(false);
	const [oldestSeq, setOldestSeq] = useState<number | null>(null);
	const [loadingOlder, setLoadingOlder] = useState(false);
	const [olderError, setOlderError] = useState("");
	const [liveDraft, setLiveDraft] = useState<{ requestId: string; text: string } | null>(null);
	const [liveActivity, setLiveActivity] = useState<{ requestId: string; label: string } | null>(null);
	const [stoppingId, setStoppingId] = useState<string | null>(null);
	const [insertionTarget, setInsertionTarget] = useState<string | null>(null);
	const [proposals, setProposals] = useState<Record<string, TrackerProposal>>({});

	const [inputText, setInputText] = useState("");
	const [pending, setPending] = useState<PendingSubmission | null>(() => readStoredPending(readStoredThreadId()));
	const [submitting, setSubmitting] = useState(false);
	const [insertingId, setInsertingId] = useState<string | null>(null);
	const [fileDraft, setFileDraft] = useState<FileDraft | null>(null);
	const [draftOpen, setDraftOpen] = useState(true);
	const [draggingFiles, setDraggingFiles] = useState(false);
	const [notice, setNotice] = useState("");
	const [panelNotice, setPanelNotice] = useState("");
	const [announcement, setAnnouncement] = useState("");
	const [showLatest, setShowLatest] = useState(false);
	const [copiedKey, setCopiedKey] = useState<string | null>(null);
	const [modelsState, setModelsState] = useState<PublicModelsState>({ defaultModelKey: null, models: [] });
	const [modelSelection, setModelSelection] = useState<ThreadModelSelection | undefined>(undefined);
	const [modelBusy, setModelBusy] = useState(false);
	const [persona, setPersona] = useState<PersonaSnapshot | null>(null);
	const [personaOpen, setPersonaOpen] = useState(false);

	// Dialog states
	const [threadDialog, setThreadDialog] = useState<ThreadDialogState>(null);
	const [threadNameInput, setThreadNameInput] = useState("");
	const [dialogNotice, setDialogNotice] = useState("");
	const [dialogBusy, setDialogBusy] = useState(false);

	const [deleteTarget, setDeleteTarget] = useState<DeleteTargetState>(null);
	const [deleteError, setDeleteError] = useState("");
	const [deleteBusy, setDeleteBusy] = useState(false);

	const [outputPreview, setOutputPreview] = useState<OutputPreviewState>(null);
	const [deleteOutputTarget, setDeleteOutputTarget] = useState<DeleteOutputTargetState>(null);
	const [deleteOutputError, setDeleteOutputError] = useState("");
	const [deleteOutputBusy, setDeleteOutputBusy] = useState(false);

	const [resendTarget, setResendTarget] = useState<ResendTargetState>(null);
	const [resendingId, setResendingId] = useState<string | null>(null);
	const [resendError, setResendError] = useState("");

	const deleteTriggerRef = useRef<HTMLElement | null>(null);
	const restoreDeleteFocusRef = useRef(false);
	const threadNameRef = useRef<HTMLInputElement>(null);
	const dragDepthRef = useRef(0);

	const conversationRef = useRef<HTMLElement>(null);
	const historyRef = useRef<HTMLDivElement>(null);
	const stageRef = useRef<HTMLDivElement>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);

	const selectionRef = useRef(0);
	const currentIdRef = useRef(currentId);
	const activeRef = useRef(active);
	const readyRef = useRef(false);
	const stickToBottomRef = useRef(true);
	const savedScrollTopRef = useRef(0);
	const preserveScrollRef = useRef<{ prevHeight: number; prevTop: number } | null>(null);
	const draftsMapRef = useRef(new Map<string, string>());
	const fileDraftsMapRef = useRef(new Map<string, FileDraft>());
	const pendingMapRef = useRef(new Map<string, PendingSubmission | null>());
	const deltaBufferRef = useRef<{ requestId: string; text: string; timer: number | undefined } | null>(null);
	const proposalLoadRef = useRef(0);
	const loadedOlderRef = useRef(false);

	currentIdRef.current = currentId;
	activeRef.current = active;
	readyRef.current = ready;

	const currentThread = useMemo(() => threads.find(({ id }) => id === currentId), [threads, currentId]);
	const currentTitle = currentThread?.title ?? fallbackTitle;
	const archived = currentThread?.state === "archived";

	const activeId = useMemo(() => {
		const running = requests.find(({ status }) => status === "running");
		return running ? running.requestId : null;
	}, [requests]);

	const threadLinksByRequest = useMemo(() => {
		const map = new Map<string, ThreadRow>();
		for (const row of threads) {
			if (row.sourceId === currentId && row.requestId) map.set(row.requestId, row);
		}
		return map;
	}, [threads, currentId]);

	const nearBottom = useCallback(() => {
		const el = conversationRef.current;
		if (!el) return true;
		return el.scrollHeight - el.scrollTop - el.clientHeight <= 48;
	}, []);

	const handleConversationScroll = useCallback(() => {
		const el = conversationRef.current;
		if (!el || !activeRef.current || el.clientHeight === 0) return;
		savedScrollTopRef.current = el.scrollTop;
		const atBottom = nearBottom();
		stickToBottomRef.current = atBottom;
		setShowLatest(!atBottom);
	}, [nearBottom]);

	useLayoutEffect(() => {
		// Re-sync scroll position after layout commits on message, draft, activity, thread, or view changes.
		void currentId;
		void requests;
		void liveDraft;
		void liveActivity;
		void pending;
		const el = conversationRef.current;
		if (!el || !active || el.clientHeight === 0) return;
		if (preserveScrollRef.current) {
			const { prevHeight, prevTop } = preserveScrollRef.current;
			preserveScrollRef.current = null;
			const nextTop = prevTop + (el.scrollHeight - prevHeight);
			el.scrollTop = nextTop;
			savedScrollTopRef.current = nextTop;
			setShowLatest(!nearBottom());
			return;
		}
		if (stickToBottomRef.current) {
			el.scrollTop = el.scrollHeight;
			savedScrollTopRef.current = el.scrollTop;
			setShowLatest(false);
			return;
		}
		if (el.scrollTop !== savedScrollTopRef.current && savedScrollTopRef.current > 0) {
			el.scrollTop = savedScrollTopRef.current;
		}
		setShowLatest(!nearBottom());
	}, [active, currentId, requests, liveDraft, liveActivity, pending, nearBottom]);

	useEffect(() => {
		const historyEl = historyRef.current;
		const convEl = conversationRef.current;
		if (!historyEl || !convEl || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(() => {
			if (!activeRef.current || !stickToBottomRef.current || preserveScrollRef.current) return;
			if (convEl.clientHeight === 0) return;
			convEl.scrollTop = convEl.scrollHeight;
			savedScrollTopRef.current = convEl.scrollTop;
			setShowLatest(false);
		});
		observer.observe(historyEl);
		return () => observer.disconnect();
	}, []);

	useEffect(() => {
		if (!threadDialog) return;
		threadNameRef.current?.focus();
		threadNameRef.current?.select();
	}, [threadDialog]);

	useEffect(() => {
		if (deleteTarget || !restoreDeleteFocusRef.current) return;
		restoreDeleteFocusRef.current = false;
		const summary = deleteTriggerRef.current;
		if (summary?.isConnected) summary.focus({ preventScroll: true });
	}, [deleteTarget]);

	useEffect(() => {
		const el = conversationRef.current;
		const onConversationClick = () => onDismissDrawer();
		el?.addEventListener("click", onConversationClick);
		return () => el?.removeEventListener("click", onConversationClick);
	}, [onDismissDrawer]);

	const loadTrackerProposals = useCallback(async (threadId: string) => {
		const load = ++proposalLoadRef.current;
		try {
			const response = await fetch(sessionPath(`/api/goals/proposals?thread=${encodeURIComponent(threadId)}`));
			if (!response.ok) return;
			const rows = (await response.json()) as TrackerProposal[];
			if (load !== proposalLoadRef.current) return;
			const next: Record<string, TrackerProposal> = {};
			for (const row of rows) next[row.requestId] = row;
			setProposals(next);
		} catch {
			// Directory stream refreshes proposals on reconnect.
		}
	}, []);

	const switchThread = useCallback(
		(id: string, title?: string) => {
			onNavigateChat();
			if (currentIdRef.current === id) return;
			if (inputText) draftsMapRef.current.set(currentIdRef.current, inputText);
			else draftsMapRef.current.delete(currentIdRef.current);

			selectionRef.current++;
			loadedOlderRef.current = false;
			stickToBottomRef.current = true;
			savedScrollTopRef.current = 0;
			preserveScrollRef.current = null;
			writeStoredThreadId(id);
			setCurrentId(id);
			if (title) setFallbackTitle(title);
			setReady(false);
			setConnectionState("connecting");
			setRequests([]);
			setHasMore(false);
			setOldestSeq(null);
			setLoadingOlder(false);
			setOlderError("");
			setLiveDraft(null);
			setLiveActivity(null);
			setStoppingId(null);
			setInsertionTarget(null);
			setProposals({});
			setSubmitting(false);
			setInsertingId(null);
			setInputText(draftsMapRef.current.get(id) ?? "");
			const stored = pendingMapRef.current.has(id) ? (pendingMapRef.current.get(id) ?? null) : readStoredPending(id);
			setPending(stored);
			setFileDraft(fileDraftsMapRef.current.get(id) ?? null);
			setDraftOpen(true);
			setNotice("");
			setPanelNotice("");
			setAnnouncement("");
			setShowLatest(false);
			setResendTarget(null);
			setResendError("");
			setResendingId(null);
			setModelSelection(undefined);
		},
		[onNavigateChat, inputText],
	);

	// Load initial user model catalog and subscribe to directory + models events
	useEffect(() => {
		let cancelled = false;
		void fetch(sessionPath("/api/models"), { cache: "no-store" })
			.then((res) => (res.ok ? (res.json() as Promise<PublicModelsState>) : undefined))
			.then((data) => {
				if (!cancelled && data) setModelsState(data);
			})
			.catch(() => {});
		void fetch(sessionPath("/api/persona"), { cache: "no-store" })
			.then((res) => (res.ok ? (res.json() as Promise<PersonaSnapshot>) : undefined))
			.then((data) => {
				if (!cancelled && data) setPersona((current) => latestPersona(current, data));
			})
			.catch(() => {});
		const directory = new EventSource(sessionPath("/api/threads/events"));
		const onDirectory = (event: MessageEvent<string>) => {
			const rows = JSON.parse(event.data) as ThreadRow[];
			setThreads(rows);
			const active = currentIdRef.current;
			if (active !== "main" && !rows.some((row) => row.id === active && row.state !== "proposed")) {
				writeStoredThreadId("main");
				setCurrentId("main");
				setFallbackTitle("主会话");
				void loadTrackerProposals("main");
				return;
			}
			void loadTrackerProposals(active);
		};
		const onProposals = () => void loadTrackerProposals(currentIdRef.current);
		const onModels = (event: MessageEvent<string>) => {
			setModelsState(JSON.parse(event.data) as PublicModelsState);
		};
		const onNotifications = (event: MessageEvent<string>) => {
			onNotificationsChange?.(JSON.parse(event.data) as NotificationSummary);
		};
		const onTasks = () => {
			onTasksChange?.();
		};
		const onPersona = (event: MessageEvent<string>) => {
			const next = JSON.parse(event.data) as PersonaSnapshot;
			setPersona((current) => latestPersona(current, next));
		};
		directory.addEventListener("directory", onDirectory);
		directory.addEventListener("goal-proposals", onProposals);
		directory.addEventListener("models", onModels);
		directory.addEventListener("notifications", onNotifications);
		directory.addEventListener("tasks", onTasks);
		directory.addEventListener("persona", onPersona);
		return () => {
			cancelled = true;
			directory.removeEventListener("directory", onDirectory);
			directory.removeEventListener("goal-proposals", onProposals);
			directory.removeEventListener("models", onModels);
			directory.removeEventListener("notifications", onNotifications);
			directory.removeEventListener("tasks", onTasks);
			directory.removeEventListener("persona", onPersona);
			directory.close();
		};
	}, [loadTrackerProposals, onNotificationsChange, onTasksChange]);

	// Active thread EventSource
	useEffect(() => {
		let closed = false;
		let stream: EventSource | null = null;
		let reconnectTimer: number | undefined;

		const clearDeltaBuffer = () => {
			if (deltaBufferRef.current?.timer !== undefined) clearTimeout(deltaBufferRef.current.timer);
			deltaBufferRef.current = null;
		};

		const connect = () => {
			if (closed) return;
			const nextStream = new EventSource(sessionPath(`${threadApiPath(currentId)}/events`));
			stream = nextStream;

			const onSnapshot = (event: MessageEvent<string>) => {
				if (stream !== nextStream) return;
				const snapshot = JSON.parse(event.data) as ThreadSnapshot;
				if (!readyRef.current) stickToBottomRef.current = true;

				clearDeltaBuffer();
				setReady(true);
				setConnectionState("online");
				setStoppingId(snapshot.stopping ?? null);
				setInsertionTarget(snapshot.insertionTarget ?? null);
				setModelSelection(snapshot.modelSelection);
				setRequests((prev) => {
					const windowOldest = snapshot.oldestSeq ?? null;
					if (!loadedOlderRef.current || prev.length === 0 || windowOldest === null) {
						setHasMore(Boolean(snapshot.hasMore));
						setOldestSeq(windowOldest);
						return snapshot.requests;
					}
					const windowIds = new Set(snapshot.requests.map((r) => r.requestId));
					const contiguous = prev.some(
						(r) => windowIds.has(r.requestId) || (r.seq !== undefined && r.seq >= windowOldest),
					);
					const older = contiguous
						? prev.filter((r) => !windowIds.has(r.requestId) && r.seq !== undefined && r.seq < windowOldest)
						: [];
					if (older.length === 0) {
						loadedOlderRef.current = false;
						setHasMore(Boolean(snapshot.hasMore));
						setOldestSeq(windowOldest);
						return snapshot.requests;
					}
					return [...older, ...snapshot.requests];
				});

				const runningDraft =
					snapshot.draft &&
					snapshot.requests.some((r) => r.requestId === snapshot.draft?.requestId && r.status === "running")
						? snapshot.draft
						: null;
				if (runningDraft) {
					deltaBufferRef.current = {
						requestId: runningDraft.requestId,
						text: runningDraft.text,
						timer: undefined,
					};
				}
				setLiveDraft(runningDraft);

				const runningActivity =
					snapshot.activity &&
					snapshot.requests.some((r) => r.requestId === snapshot.activity?.requestId && r.status === "running")
						? snapshot.activity
						: null;
				setLiveActivity(runningActivity);

				const currentPending = pendingMapRef.current.get(currentId) ?? readStoredPending(currentId);
				if (currentPending && snapshot.requests.some((r) => r.requestId === currentPending.requestId)) {
					if (fileDraftsMapRef.current.get(currentId)?.id === currentPending.requestId) {
						fileDraftsMapRef.current.delete(currentId);
						setFileDraft(null);
					}
					pendingMapRef.current.set(currentId, null);
					writeStoredPending(currentId, null);
					setPending(null);
					setNotice("");
				}
			};

			const onRequest = (event: MessageEvent<string>) => {
				if (stream !== nextStream) return;
				const req = JSON.parse(event.data) as ChatRequest;
				setRequests((prev) => {
					const idx = prev.findIndex((item) => item.requestId === req.requestId);
					const prevItem = idx >= 0 ? prev[idx] : undefined;
					if (prevItem?.status !== req.status) setAnnouncement(statusLabels[req.status]);
					if (idx < 0) return [...prev, req];
					const next = prev.slice();
					next[idx] = req;
					return next;
				});
				if (req.status !== "running") {
					if (deltaBufferRef.current?.requestId === req.requestId) {
						clearDeltaBuffer();
						setLiveDraft(null);
					}
					setLiveActivity((prev) => (prev?.requestId === req.requestId ? null : prev));
					setStoppingId((prev) => (prev === req.requestId ? null : prev));
				} else if (deltaBufferRef.current?.requestId === req.requestId) {
					clearDeltaBuffer();
					setLiveDraft(null);
				}

				const currentPending = pendingMapRef.current.get(currentId) ?? readStoredPending(currentId);
				if (currentPending?.requestId === req.requestId) {
					if (fileDraftsMapRef.current.get(currentId)?.id === currentPending.requestId) {
						fileDraftsMapRef.current.delete(currentId);
						setFileDraft(null);
					}
					pendingMapRef.current.set(currentId, null);
					writeStoredPending(currentId, null);
					setPending(null);
					setNotice("");
				}
			};

			const onRequestRemoved = (event: MessageEvent<string>) => {
				if (stream !== nextStream) return;
				const { requestId } = JSON.parse(event.data) as { requestId: string };
				setRequests((prev) => prev.filter((item) => item.requestId !== requestId));
			};

			const onDelta = (event: MessageEvent<string>) => {
				if (stream !== nextStream) return;
				const { requestId, text } = JSON.parse(event.data) as { requestId: string; text: string };
				if (!text) return;
				setLiveActivity((prev) => (prev?.requestId === requestId ? null : prev));
				if (!deltaBufferRef.current || deltaBufferRef.current.requestId !== requestId) {
					clearDeltaBuffer();
					deltaBufferRef.current = { requestId, text, timer: undefined };
				} else {
					deltaBufferRef.current.text += text;
				}
				const buf = deltaBufferRef.current;
				if (buf.timer !== undefined) return;
				buf.timer = window.setTimeout(() => {
					buf.timer = undefined;
					if (deltaBufferRef.current !== buf) return;
					setLiveDraft({ requestId: buf.requestId, text: buf.text });
				}, 80);
			};

			const onActivity = (event: MessageEvent<string>) => {
				if (stream !== nextStream) return;
				const { requestId, label } = JSON.parse(event.data) as { requestId: string; label: string | null };
				setLiveActivity(label ? { requestId, label } : null);
			};

			const onAttachmentDeleted = (event: MessageEvent<string>) => {
				if (stream !== nextStream) return;
				const { id } = JSON.parse(event.data) as { id: string };
				setRequests((prev) =>
					prev.map((req) =>
						req.attachments?.some((file) => file.id === id)
							? {
									...req,
									attachments: req.attachments.map((file) =>
										file.id === id ? { ...file, deleted: true } : file,
									),
								}
							: req,
					),
				);
			};

			const onOutputDeleted = (event: MessageEvent<string>) => {
				if (stream !== nextStream) return;
				const { id } = JSON.parse(event.data) as { id: string };
				setRequests((prev) =>
					prev.map((req) =>
						req.outputs?.some((file) => file.id === id)
							? {
									...req,
									outputs: req.outputs.map((file) => (file.id === id ? { ...file, deleted: true } : file)),
								}
							: req,
					),
				);
				setOutputPreview((prev) => (prev?.file.id === id ? null : prev));
			};

			const onStopping = (event: MessageEvent<string>) => {
				if (stream !== nextStream) return;
				const { requestId } = JSON.parse(event.data) as { requestId: string | null };
				setStoppingId(requestId);
			};

			const onSteering = (event: MessageEvent<string>) => {
				if (stream !== nextStream) return;
				const { requestId } = JSON.parse(event.data) as { requestId: string | null };
				setInsertionTarget(requestId);
			};

			const onModel = (event: MessageEvent<string>) => {
				if (stream !== nextStream) return;
				setModelSelection(JSON.parse(event.data) as ThreadModelSelection);
			};

			const onError = () => {
				if (stream !== nextStream) return;
				triggerSessionCheck();
				setConnectionState("retrying");
				if (nextStream.readyState === EventSource.CLOSED) {
					reconnectTimer = window.setTimeout(() => {
						if (!closed && stream === nextStream) connect();
					}, 2000);
				}
			};

			nextStream.addEventListener("snapshot", onSnapshot);
			nextStream.addEventListener("request", onRequest);
			nextStream.addEventListener("request-removed", onRequestRemoved);
			nextStream.addEventListener("delta", onDelta);
			nextStream.addEventListener("activity", onActivity);
			nextStream.addEventListener("attachment-deleted", onAttachmentDeleted);
			nextStream.addEventListener("output-deleted", onOutputDeleted);
			nextStream.addEventListener("stopping", onStopping);
			nextStream.addEventListener("steering", onSteering);
			nextStream.addEventListener("model", onModel);
			nextStream.addEventListener("error", onError);
		};

		void loadTrackerProposals(currentId);
		connect();

		return () => {
			closed = true;
			clearDeltaBuffer();
			if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
			stream?.close();
		};
	}, [currentId, loadTrackerProposals]);

	const submitPending = useCallback(
		async (attempt: PendingSubmission) => {
			if (archived) return;
			const threadId = currentIdRef.current;
			const selected = selectionRef.current;
			setSubmitting(true);
			setNotice("");
			try {
				const response = await postJson(`${threadApiPath(threadId)}/messages`, {
					requestId: attempt.requestId,
					text: attempt.text,
					attachmentDigest: attempt.attachmentDigest,
				});
				if (selected !== selectionRef.current) return;
				if (response.ok) {
					const data = (await response.json()) as {
						requestId: string;
						receivedAt: number;
						status: RequestStatus;
						attachments?: HistoryAttachment[];
					};
					if (selected !== selectionRef.current) return;
					if (fileDraftsMapRef.current.get(threadId)?.id === attempt.requestId) {
						fileDraftsMapRef.current.delete(threadId);
						setFileDraft(null);
					}
					pendingMapRef.current.set(threadId, null);
					writeStoredPending(threadId, null);
					setPending(null);
					setRequests((prev) =>
						prev.some((r) => r.requestId === data.requestId)
							? prev
							: [
									...prev,
									{
										requestId: data.requestId,
										receivedAt: data.receivedAt,
										status: data.status,
										attachments: data.attachments,
										user: { text: attempt.text },
										replies: [],
									},
								],
					);
					setAnnouncement(statusLabels.received);
				} else if (response.status === 400 || response.status === 413 || response.status === 409) {
					setInputText((prev) => (prev ? `${attempt.text}\n${prev}` : attempt.text));
					pendingMapRef.current.set(threadId, null);
					writeStoredPending(threadId, null);
					setPending(null);
					if (attempt.attachmentCount) {
						const draft = fileDraftsMapRef.current.get(threadId);
						if (draft) {
							const reset: FileDraft = {
								...draft,
								items: draft.items.map((item) => ({ ...item, state: "selected" })),
							};
							fileDraftsMapRef.current.set(threadId, reset);
							setFileDraft(reset);
						}
					}
					const data =
						response.status === 409 ? ((await response.json().catch(() => ({}))) as { error?: string }) : {};
					if (selected === selectionRef.current) {
						setNotice(data.error ?? "消息未接收。请缩短内容或移除无法发送的字符后再试。");
					}
				} else {
					setNotice("未收到发送回执，可以用同一请求重试。");
				}
			} catch {
				if (selected === selectionRef.current) setNotice("未收到发送回执，可以用同一请求重试。");
			} finally {
				if (selected === selectionRef.current) setSubmitting(false);
			}
		},
		[archived],
	);

	const startSubmission = useCallback(
		(text: string, files?: FileDraft, digest?: string) => {
			const threadId = currentIdRef.current;
			const next: PendingSubmission = {
				requestId: files?.id ?? newToken(),
				text,
				receivedAt: Date.now(),
				...(files ? { attachmentDigest: digest, attachmentCount: files.items.length } : {}),
			};
			pendingMapRef.current.set(threadId, next);
			writeStoredPending(threadId, next);
			stickToBottomRef.current = true;
			setPending(next);
			void submitPending(next);
		},
		[submitPending],
	);

	const uploadDraftAndSend = useCallback(
		async (draft: FileDraft, text: string) => {
			const threadId = currentIdRef.current;
			const selected = selectionRef.current;
			const headers = { "X-Upload-Request": draft.id };
			let current: FileDraft = { ...draft, sending: true };
			fileDraftsMapRef.current.set(threadId, current);
			setFileDraft(current);
			setNotice("");
			try {
				if (current.items.reduce((sum, { file }) => sum + file.size, 0) > 50_000_000) {
					throw new Error("每条消息的附件总量不能超过 50 MB。");
				}
				for (const id of current.removed) {
					const res = await fetch(attachmentUrl(threadId, id), {
						method: "DELETE",
						headers,
						signal: AbortSignal.timeout(12_000),
					});
					if (!res.ok) throw new Error("未能移除已暂存附件，请重试发送。");
				}
				current = { ...current, removed: [] };
				fileDraftsMapRef.current.set(threadId, current);
				setFileDraft(current);

				for (let i = 0; i < current.items.length; i++) {
					if (selected !== selectionRef.current) return;
					const item = current.items[i];
					if (item.state === "uploaded") continue;
					current = {
						...current,
						items: current.items.map((it, idx) =>
							idx === i ? { ...it, state: "uploading", error: undefined } : it,
						),
					};
					fileDraftsMapRef.current.set(threadId, current);
					setFileDraft(current);
					try {
						const res = await fetch(attachmentUrl(threadId, item.id), {
							method: "PUT",
							headers: {
								...headers,
								"Content-Type": "application/octet-stream",
								"X-Filename": encodeURIComponent(item.file.name),
							},
							body: item.file,
							signal: AbortSignal.timeout(180_000),
						});
						if (!res.ok) {
							const data = (await res.json().catch(() => ({}))) as { error?: string };
							throw new Error(data.error ?? (res.status === 413 ? "附件超过上传上限。" : "附件未上传。"));
						}
						current = {
							...current,
							items: current.items.map((it, idx) => (idx === i ? { ...it, state: "uploaded" } : it)),
						};
						fileDraftsMapRef.current.set(threadId, current);
						setFileDraft(current);
					} catch (error) {
						const errObj = error instanceof Error ? error : new Error("附件未上传。");
						const detail =
							errObj.name === "TimeoutError"
								? "上传超时，附件未确认。"
								: errObj.message === "Failed to fetch"
									? "连接中断，附件未确认。"
									: errObj.message;
						current = {
							...current,
							items: current.items.map((it, idx) =>
								idx === i ? { ...it, state: "failed", error: detail } : it,
							),
						};
						fileDraftsMapRef.current.set(threadId, current);
						setFileDraft(current);
						throw new Error(`${item.file.name} 未完成上传。请重试发送，或移除该附件。`);
					}
				}

				const ids = `${current.items
					.map(({ id }) => id)
					.sort()
					.join("\n")}\n`;
				const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ids));
				const digest = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
				if (selected !== selectionRef.current || archived) return;
				setInputText((prev) => (prev === text ? "" : prev));
				startSubmission(text, current, digest);
			} catch (error) {
				if (selected === selectionRef.current) {
					setNotice(error instanceof Error ? error.message : "上传失败。");
				}
			} finally {
				const latestDraft = fileDraftsMapRef.current.get(threadId);
				if (latestDraft) {
					const done: FileDraft = { ...latestDraft, sending: false };
					fileDraftsMapRef.current.set(threadId, done);
					if (currentIdRef.current === threadId) setFileDraft(done);
				}
			}
		},
		[archived, startSubmission],
	);

	const sendDisabled =
		!ready ||
		archived ||
		Boolean(pending) ||
		Boolean(fileDraft?.sending) ||
		(!inputText.trim() && !(fileDraft && fileDraft.items.length > 0));

	const pickerDisabled = !ready || archived || Boolean(pending) || Boolean(fileDraft?.sending);

	const stopDisabled = connectionState !== "online" || (activeId !== null && stoppingId === activeId);

	const addFiles = useCallback(
		(files: File[]) => {
			if (pickerDisabled || files.length === 0) return;
			const threadId = currentIdRef.current;
			const existing = fileDraftsMapRef.current.get(threadId) ?? {
				id: newToken(),
				items: [],
				removed: [],
				sending: false,
			};
			const next: FileDraft = {
				...existing,
				items: [...existing.items, ...files.map((file) => ({ id: newToken(), file, state: "selected" as const }))],
			};
			fileDraftsMapRef.current.set(threadId, next);
			setFileDraft(next);
			setDraftOpen(true);
		},
		[pickerDisabled],
	);

	function handleRemoveDraftItem(item: StagedFileItem) {
		if (!fileDraft) return;
		const remaining = fileDraft.items.filter((candidate) => candidate.id !== item.id);
		const removed = item.state !== "selected" ? [...fileDraft.removed, item.id] : fileDraft.removed;
		if (remaining.length === 0) {
			fileDraftsMapRef.current.delete(currentId);
			setFileDraft(null);
			for (const id of removed) {
				void fetch(attachmentUrl(currentId, id), {
					method: "DELETE",
					headers: { "X-Upload-Request": fileDraft.id },
					signal: AbortSignal.timeout(12_000),
				}).catch(() => {});
			}
		} else {
			const next = { ...fileDraft, items: remaining, removed };
			fileDraftsMapRef.current.set(currentId, next);
			setFileDraft(next);
		}
	}

	// Workspace file drag-and-drop
	useEffect(() => {
		const el = stageRef.current;
		if (!el || !active) return;
		const hasFiles = (event: globalThis.DragEvent) =>
			Boolean(event.dataTransfer?.types && Array.from(event.dataTransfer.types).includes("Files"));
		const onDragEnter = (event: globalThis.DragEvent) => {
			if (pickerDisabled || !hasFiles(event)) return;
			event.preventDefault();
			dragDepthRef.current++;
			setDraggingFiles(true);
		};
		const onDragOver = (event: globalThis.DragEvent) => {
			if (pickerDisabled || !hasFiles(event)) return;
			event.preventDefault();
			if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
		};
		const onDragLeave = (event: globalThis.DragEvent) => {
			if (!hasFiles(event)) return;
			dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
			if (dragDepthRef.current === 0) setDraggingFiles(false);
		};
		const onDrop = (event: globalThis.DragEvent) => {
			dragDepthRef.current = 0;
			setDraggingFiles(false);
			if (pickerDisabled || !event.dataTransfer?.files.length) return;
			event.preventDefault();
			addFiles(Array.from(event.dataTransfer.files));
		};
		el.addEventListener("dragenter", onDragEnter);
		el.addEventListener("dragover", onDragOver);
		el.addEventListener("dragleave", onDragLeave);
		el.addEventListener("drop", onDrop);
		return () => {
			el.removeEventListener("dragenter", onDragEnter);
			el.removeEventListener("dragover", onDragOver);
			el.removeEventListener("dragleave", onDragLeave);
			el.removeEventListener("drop", onDrop);
		};
	}, [active, pickerDisabled, addFiles]);

	function handleComposerSubmit(event?: FormEvent) {
		event?.preventDefault();
		if (sendDisabled) return;
		if (modelSelection !== undefined) {
			const effectiveModel =
				modelsState.models.find((item) => item.modelKey === modelSelection.effectiveModelKey) ??
				modelsState.models.find((item) => item.isDefault) ??
				modelsState.models[0];
			if (!effectiveModel) {
				setNotice("当前暂无可用模型，请联系管理员配置后再试。");
				return;
			}
			if (
				fileDraft?.items.some(({ file }) => /\.(png|jpe?g|webp)$/i.test(file.name)) &&
				!effectiveModel.supportsImages
			) {
				setNotice("当前模型不支持图片输入，请切换支持图片的模型或移除图片。");
				return;
			}
		}
		if (fileDraft && fileDraft.items.length > 0) {
			void uploadDraftAndSend(fileDraft, inputText);
			return;
		}
		const text = inputText;
		setInputText("");
		startSubmission(text);
	}

	async function handleSelectModel(modelKey: string, thinkingLevel?: ThinkingLevel) {
		if (archived || modelBusy) return;
		const threadId = currentIdRef.current;
		const selected = selectionRef.current;
		setModelBusy(true);
		setNotice("");
		try {
			const response = await postJson(`${threadApiPath(threadId)}/model`, {
				modelKey,
				...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
			});
			if (selected !== selectionRef.current) return;
			if (!response.ok) {
				const data = (await response.json().catch(() => ({}))) as { error?: string };
				setNotice(data.error ?? "切换模型失败，请重试。");
				return;
			}
			const nextSelection = (await response.json()) as ThreadModelSelection;
			if (selected === selectionRef.current) setModelSelection(nextSelection);
		} catch {
			if (selected === selectionRef.current) setNotice("未收到切换回执，请检查连接后重试。");
		} finally {
			if (selected === selectionRef.current) setModelBusy(false);
		}
	}

	const handleInsertQueued = useCallback(
		async (req: ChatRequest) => {
			if (
				!ready ||
				archived ||
				Boolean(pending) ||
				insertingId !== null ||
				connectionState !== "online" ||
				!insertionTarget ||
				stoppingId === insertionTarget
			) {
				return;
			}
			const id = currentIdRef.current;
			const selected = selectionRef.current;
			setInsertingId(req.requestId);
			setNotice("");
			try {
				const response = await postJson(`${threadApiPath(id)}/insert`, {
					requestId: insertionTarget,
					queuedRequestId: req.requestId,
				});
				if (response.ok) {
					if (selected === selectionRef.current) {
						setRequests((prev) => prev.filter((item) => item.requestId !== req.requestId));
					}
				} else if (response.status === 409 || response.status === 400 || response.status === 413) {
					const data = (await response.json().catch(() => ({}))) as { error?: string };
					if (selected === selectionRef.current) setNotice(data.error ?? "插入未完成。");
				} else if (selected === selectionRef.current) {
					setNotice("未收到插入回执，消息仍在排队。请先查看回复状态。");
				}
			} catch {
				if (selected === selectionRef.current) setNotice("未收到插入回执，消息仍在排队。请先查看回复状态。");
			} finally {
				if (currentIdRef.current === id) setInsertingId(null);
			}
		},
		[archived, connectionState, insertingId, insertionTarget, pending, ready, stoppingId],
	);

	async function handleStop() {
		const requestId = activeId;
		const selected = selectionRef.current;
		if (!requestId || stopDisabled) return;
		setStoppingId(requestId);
		setNotice("");
		try {
			const response = await postJson(`${threadApiPath(currentIdRef.current)}/stop`, { requestId });
			if (selected !== selectionRef.current) return;
			if (response.ok) return;
			if (response.status === 409 && activeId !== requestId) return;
			setNotice(response.status === 409 ? "该回复已结束或正在收尾。" : "未能停止回复，请重试。");
		} catch {
			if (selected !== selectionRef.current) return;
			setNotice("未收到停止回执，请在重连后查看状态。");
		}
		setStoppingId((prev) => (prev === requestId ? null : prev));
	}

	const changeThread = useCallback(async (path: string, body: object = {}) => {
		const response = await postJson(path, body).catch(() => {
			throw new Error("未收到回执，请检查连接后重试。");
		});
		const data = (await response.json().catch(() => ({}))) as { id?: string; error?: string };
		if (!response.ok) throw new Error(data.error ?? "操作失败，请重试。");
		return data;
	}, []);

	function openThreadDialog(action: "create" | "continue" | "rename", title: string, initial = "") {
		onDismissDrawer();
		setThreadDialog({ action, title });
		setThreadNameInput(initial);
		setDialogNotice("");
	}

	async function handleThreadDialogSubmit(event: FormEvent) {
		event.preventDefault();
		if (!threadDialog || dialogBusy) return;
		const title = threadNameInput.trim();
		if (!title) return;
		if (threadDialog.action === "continue") {
			if (!ready || archived || pending) {
				setDialogNotice("会话尚未连接，或有消息尚未确认。请稍后再试。");
				return;
			}
			setThreadDialog(null);
			startSubmission(`延续到旁聊：${title}`);
			return;
		}
		setDialogBusy(true);
		setDialogNotice("");
		try {
			const creating = threadDialog.action === "create";
			const result = await changeThread(creating ? "/api/threads" : `${threadApiPath(currentId)}/rename`, { title });
			setThreadDialog(null);
			if (creating && result.id) switchThread(result.id, title);
		} catch (error) {
			setDialogNotice(error instanceof Error ? error.message : "操作失败，请重试。");
		} finally {
			setDialogBusy(false);
		}
	}

	async function handleManageThread(action: "archive" | "restore", threadId = currentId) {
		const selected = selectionRef.current;
		if (action === "archive") setPanelNotice("");
		else setNotice("");
		try {
			await changeThread(`${threadApiPath(threadId)}/${action}`);
			if (action === "archive" && selected === selectionRef.current) onDismissDrawer();
		} catch (error) {
			const msg = error instanceof Error ? error.message : "操作失败，请重试。";
			if (selected === selectionRef.current) {
				if (action === "archive") setPanelNotice(msg);
				else setNotice(msg);
			}
		}
	}

	async function handleDeleteAttachment(event: FormEvent) {
		event.preventDefault();
		if (!deleteTarget || deleteBusy) return;
		const { threadId, file } = deleteTarget;
		setDeleteBusy(true);
		setDeleteError("");
		try {
			const response = await fetch(attachmentUrl(threadId, file.id), {
				method: "DELETE",
				signal: AbortSignal.timeout(12_000),
			});
			if (!response.ok) {
				const data = (await response.json().catch(() => ({}))) as { error?: string };
				throw new Error(data.error ?? "删除失败，请重试。");
			}
			if (threadId === currentIdRef.current) {
				setRequests((prev) =>
					prev.map((req) =>
						req.attachments?.some((f) => f.id === file.id)
							? {
									...req,
									attachments: req.attachments.map((f) => (f.id === file.id ? { ...f, deleted: true } : f)),
								}
							: req,
					),
				);
			}
			restoreDeleteFocusRef.current = true;
			setDeleteTarget(null);
		} catch (error) {
			setDeleteError(error instanceof Error ? error.message : "删除失败，请重试。");
		} finally {
			setDeleteBusy(false);
		}
	}

	async function handleDeleteOutput(event: FormEvent) {
		event.preventDefault();
		if (!deleteOutputTarget || deleteOutputBusy) return;
		const { threadId, file } = deleteOutputTarget;
		setDeleteOutputBusy(true);
		setDeleteOutputError("");
		try {
			const response = await fetch(outputUrl(threadId, file.id), {
				method: "DELETE",
				signal: AbortSignal.timeout(12_000),
			});
			if (!response.ok) {
				const data = (await response.json().catch(() => ({}))) as { error?: string };
				throw new Error(data.error ?? "删除失败，请重试。");
			}
			if (threadId === currentIdRef.current) {
				setRequests((prev) =>
					prev.map((req) =>
						req.outputs?.some((f) => f.id === file.id)
							? {
									...req,
									outputs: req.outputs.map((f) => (f.id === file.id ? { ...f, deleted: true } : f)),
								}
							: req,
					),
				);
			}
			setOutputPreview((prev) => (prev?.file.id === file.id ? null : prev));
			setDeleteOutputTarget(null);
		} catch (error) {
			setDeleteOutputError(error instanceof Error ? error.message : "删除失败，请重试。");
		} finally {
			setDeleteOutputBusy(false);
		}
	}

	async function handleLoadOlder() {
		if (loadingOlder || !hasMore || oldestSeq === null) return;
		const threadId = currentIdRef.current;
		const selected = selectionRef.current;
		const el = conversationRef.current;
		const prevHeight = el?.scrollHeight ?? 0;
		const prevTop = el?.scrollTop ?? 0;
		setLoadingOlder(true);
		setOlderError("");
		try {
			const response = await fetch(sessionPath(`${threadApiPath(threadId)}?before=${oldestSeq}`), {
				cache: "no-store",
			});
			if (selected !== selectionRef.current) return;
			if (!response.ok) {
				const data = (await response.json().catch(() => ({}))) as { error?: string };
				throw new Error(data.error ?? "未能加载更早消息，请重试。");
			}
			const page = (await response.json()) as ThreadSnapshot;
			if (selected !== selectionRef.current) return;
			loadedOlderRef.current = true;
			stickToBottomRef.current = false;
			preserveScrollRef.current = el ? { prevHeight, prevTop } : null;
			setHasMore(Boolean(page.hasMore));
			if (page.oldestSeq !== undefined && page.oldestSeq !== null) setOldestSeq(page.oldestSeq);
			setRequests((prev) => {
				const existing = new Set(prev.map((r) => r.requestId));
				const added = page.requests.filter((r) => !existing.has(r.requestId));
				return added.length ? [...added, ...prev] : prev;
			});
		} catch (error) {
			if (selected === selectionRef.current) {
				setOlderError(error instanceof Error ? error.message : "未能加载更早消息，请重试。");
			}
		} finally {
			if (selected === selectionRef.current) setLoadingOlder(false);
		}
	}

	const executeResend = useCallback(
		async (sourceRequestId: string, includeAttachments: boolean) => {
			if (archived || resendingId) return;
			const threadId = currentIdRef.current;
			const selected = selectionRef.current;
			setResendingId(sourceRequestId);
			setResendError("");
			setNotice("");
			try {
				const response = await postJson(`${threadApiPath(threadId)}/resend`, {
					requestId: newToken(),
					sourceRequestId,
					includeAttachments,
				});
				if (selected !== selectionRef.current) return;
				if (!response.ok) {
					const data = (await response.json().catch(() => ({}))) as { error?: string };
					const message = data.error ?? "重新发送失败，请重试。";
					if (resendTarget?.requestId === sourceRequestId) setResendError(message);
					else setNotice(message);
					return;
				}
				stickToBottomRef.current = true;
				setResendTarget(null);
				setAnnouncement(statusLabels.received);
			} catch {
				if (selected === selectionRef.current) {
					const message = "未收到重发回执，请检查连接后重试。";
					if (resendTarget?.requestId === sourceRequestId) setResendError(message);
					else setNotice(message);
				}
			} finally {
				if (selected === selectionRef.current) setResendingId(null);
			}
		},
		[archived, resendingId, resendTarget],
	);

	const handleResendClick = useCallback(
		(req: ChatRequest) => {
			if (archived || !ready || pending || resendingId) return;
			const hasAttachments = Boolean(req.attachments && req.attachments.length > 0);
			const hasDeletedAttachment = Boolean(req.attachments?.some((file) => file.deleted));
			const includeAttachments = hasAttachments && !hasDeletedAttachment;
			const mayHaveSideEffects = req.status === "interrupted" || req.user.id !== null;
			if (mayHaveSideEffects || hasDeletedAttachment) {
				setResendError("");
				setResendTarget({
					requestId: req.requestId,
					includeAttachments,
					hasDeletedAttachment,
					mayHaveSideEffects,
				});
				return;
			}
			void executeResend(req.requestId, includeAttachments);
		},
		[archived, ready, pending, resendingId, executeResend],
	);

	const handleCopyText = useCallback((key: string, text: string) => {
		if (!text || !navigator.clipboard) return;
		void navigator.clipboard.writeText(text).then(() => {
			setCopiedKey(key);
			setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1500);
		});
	}, []);

	const handleDeleteAttachmentClick = useCallback((file: HistoryAttachment, summary: HTMLElement | null) => {
		deleteTriggerRef.current = summary;
		setDeleteError("");
		setDeleteTarget({ threadId: currentIdRef.current, file });
	}, []);

	const handleConfirmThreadLink = useCallback(
		async (link: ThreadRow) => {
			await changeThread(`${threadApiPath(link.id)}/confirm`);
			switchThread(link.id, link.title);
		},
		[changeThread, switchThread],
	);

	const handleDecideProposal = useCallback(
		async (proposal: TrackerProposal, decision: "accept" | "decline") => {
			await changeThread(`/api/goals/proposals/${proposal.id}`, { decision });
			await loadTrackerProposals(currentIdRef.current);
		},
		[changeThread, loadTrackerProposals],
	);

	const savePersona = useCallback(async (fields: PersonaFields, version: number): Promise<PersonaSaveResult> => {
		try {
			const response = await fetch(sessionPath("/api/persona"), {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ ...fields, version }),
				signal: AbortSignal.timeout(12_000),
			});
			const data = (await response.json().catch(() => ({}))) as {
				error?: string;
				fields?: Record<string, string>;
				latest?: PersonaSnapshot;
			};
			if (response.ok) {
				setPersona((current) => latestPersona(current, data as PersonaSnapshot));
				return { ok: true, snapshot: data as PersonaSnapshot };
			}
			if (data.latest) setPersona((current) => latestPersona(current, data.latest as PersonaSnapshot));
			return {
				ok: false,
				error: data.error ?? "保存失败，请重试。",
				...(data.fields ? { fields: data.fields } : {}),
			};
		} catch {
			return { ok: false, error: "未收到保存回执，请检查连接后重试。" };
		}
	}, []);

	const confirmPersonaDraft = useCallback(async (draft: PersonaDraft) => {
		let response: Response;
		try {
			response = await fetch(sessionPath(`/api/persona/drafts/${draft.id}/confirm`), {
				method: "POST",
				signal: AbortSignal.timeout(12_000),
			});
		} catch {
			throw new Error("未收到确认回执，请检查连接后重试。");
		}
		const data = (await response.json().catch(() => ({}))) as {
			error?: string;
			latest?: PersonaSnapshot;
		};
		if (response.ok) {
			setPersona((current) => latestPersona(current, data as PersonaSnapshot));
			return;
		}
		if (data.latest) setPersona((current) => latestPersona(current, data.latest as PersonaSnapshot));
		throw new Error(data.error ?? "确认失败，请重试。");
	}, []);

	const continueDisabled = !ready || Boolean(pending) || archived || Boolean(fileDraft?.sending);

	commandsRef.current = {
		openThreadDialog,
		archiveThread: (threadId) => void handleManageThread("archive", threadId),
		switchThread,
		openPersona: () => setPersonaOpen(true),
	};

	useEffect(() => {
		if (!active) setPersonaOpen(false);
	}, [active]);

	useEffect(() => {
		onStateChange({
			threads,
			currentId,
			currentTitle,
			archived,
			continueDisabled,
			panelNotice,
			connectionState,
		});
	}, [threads, currentId, currentTitle, archived, continueDisabled, panelNotice, connectionState, onStateChange]);

	return (
		<>
			<div ref={stageRef} className="chat-stage" hidden={!active}>
				<main
					ref={conversationRef}
					id="conversation"
					aria-labelledby="thread-title"
					tabIndex={-1}
					onScroll={handleConversationScroll}
				>
					<MessageList
						historyRef={historyRef}
						currentId={currentId}
						ready={ready}
						online={connectionState === "online"}
						archived={archived}
						assistantName={persona?.assistantName ?? ""}
						defaultAssistantName={persona?.defaultAssistantName ?? "Clio"}
						personaPresets={persona?.presets ?? noPersonaPresets}
						requests={requests}
						hasMore={hasMore}
						oldestSeq={oldestSeq}
						loadingOlder={loadingOlder}
						olderError={olderError}
						liveDraft={liveDraft}
						liveActivity={liveActivity}
						insertionTarget={insertionTarget}
						stoppingId={stoppingId}
						insertingId={insertingId}
						pending={pending}
						submitting={submitting}
						resendingId={resendingId}
						copiedKey={copiedKey}
						threadLinksByRequest={threadLinksByRequest}
						proposals={proposals}
						personaDrafts={persona?.drafts ?? noPersonaDrafts}
						onLoadOlder={() => void handleLoadOlder()}
						onDeleteAttachmentClick={handleDeleteAttachmentClick}
						onPreviewOutput={(file) => setOutputPreview({ threadId: currentIdRef.current, file })}
						onDeleteOutputClick={(file) => {
							setDeleteOutputError("");
							setDeleteOutputTarget({ threadId: currentIdRef.current, file });
						}}
						onCopyText={handleCopyText}
						onInsertQueued={(req) => void handleInsertQueued(req)}
						onResendClick={handleResendClick}
						onSwitchThread={switchThread}
						onConfirmThreadLink={handleConfirmThreadLink}
						onDecideProposal={handleDecideProposal}
						onConfirmPersonaDraft={confirmPersonaDraft}
						onRetryPending={(attempt) => void submitPending(attempt)}
					/>
				</main>

				<Composer
					archived={archived}
					showLatest={showLatest}
					assistantName={persona?.assistantName ?? ""}
					inputText={inputText}
					fileDraft={fileDraft}
					draftOpen={draftOpen}
					activeId={activeId}
					stoppingId={stoppingId}
					sendDisabled={sendDisabled}
					pickerDisabled={pickerDisabled}
					stopDisabled={stopDisabled}
					hasPending={Boolean(pending)}
					notice={notice}
					announcement={announcement}
					modelsState={modelsState}
					modelSelection={modelSelection}
					modelBusy={modelBusy}
					fileInputRef={fileInputRef}
					onJumpLatest={() => {
						const el = conversationRef.current;
						stickToBottomRef.current = true;
						el?.focus({ preventScroll: true });
						if (el) {
							el.scrollTop = el.scrollHeight;
							savedScrollTopRef.current = el.scrollTop;
						}
						setShowLatest(false);
					}}
					onRestoreThread={() => void handleManageThread("restore")}
					onInputChange={setInputText}
					onSubmit={handleComposerSubmit}
					onAddFiles={addFiles}
					onToggleDraftOpen={setDraftOpen}
					onRemoveDraftItem={handleRemoveDraftItem}
					onStop={() => void handleStop()}
					onSelectModel={(modelKey, thinkingLevel) => void handleSelectModel(modelKey, thinkingLevel)}
				/>

				{draggingFiles && (
					<div className="drop-overlay" aria-hidden="true">
						<div className="drop-overlay-card">松开鼠标添加附件</div>
					</div>
				)}
			</div>

			<ChatDialogs
				threadDialog={threadDialog}
				threadNameRef={threadNameRef}
				threadNameInput={threadNameInput}
				dialogNotice={dialogNotice}
				dialogBusy={dialogBusy}
				onThreadNameChange={setThreadNameInput}
				onCloseThreadDialog={() => {
					if (!dialogBusy) setThreadDialog(null);
				}}
				onSubmitThreadDialog={(event) => void handleThreadDialogSubmit(event)}
				deleteTarget={deleteTarget}
				deleteError={deleteError}
				deleteBusy={deleteBusy}
				onCloseDeleteDialog={() => {
					if (!deleteBusy) setDeleteTarget(null);
				}}
				onConfirmDeleteAttachment={(event) => void handleDeleteAttachment(event)}
				outputPreview={outputPreview}
				onCloseOutputPreview={() => setOutputPreview(null)}
				deleteOutputTarget={deleteOutputTarget}
				deleteOutputError={deleteOutputError}
				deleteOutputBusy={deleteOutputBusy}
				onCloseDeleteOutputDialog={() => {
					if (!deleteOutputBusy) setDeleteOutputTarget(null);
				}}
				onConfirmDeleteOutput={(event) => void handleDeleteOutput(event)}
				resendTarget={resendTarget}
				resendError={resendError}
				resendingId={resendingId}
				onCloseResendDialog={() => {
					if (!resendingId) setResendTarget(null);
				}}
				onConfirmResend={(requestId, includeAttachments) => void executeResend(requestId, includeAttachments)}
			/>

			<PersonaPanel
				open={personaOpen}
				snapshot={persona}
				onClose={() => setPersonaOpen(false)}
				onSave={savePersona}
			/>
		</>
	);
}
