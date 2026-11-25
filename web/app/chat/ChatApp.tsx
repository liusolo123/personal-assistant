import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { sessionPath, triggerSessionCheck } from "../shared/session.ts";
import {
	attachmentUrl,
	newToken,
	postJson,
	readStoredPending,
	readStoredThreadId,
	statusLabels,
	threadApiPath,
	writeStoredPending,
	writeStoredThreadId,
} from "./api.ts";
import { ChatDialogs, type DeleteTargetState, type ResendTargetState, type ThreadDialogState } from "./ChatDialogs.tsx";
import { Composer } from "./Composer.tsx";
import { MessageList } from "./MessageList.tsx";
import { Sidebar } from "./Sidebar.tsx";
import type {
	ChatRequest,
	FileDraft,
	HistoryAttachment,
	PendingSubmission,
	RequestStatus,
	StagedFileItem,
	ThreadRow,
	ThreadSnapshot,
	TrackerProposal,
} from "./types.ts";

export function ChatApp() {
	const [docked, setDocked] = useState(() => matchMedia("(min-width: 760px)").matches);
	const [panelOpen, setPanelOpen] = useState(() => matchMedia("(min-width: 760px)").matches);
	const [logoutVisible, setLogoutVisible] = useState(false);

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
	const [inserting, setInserting] = useState(false);
	const [fileDraft, setFileDraft] = useState<FileDraft | null>(null);
	const [draftOpen, setDraftOpen] = useState(true);
	const [draggingFiles, setDraggingFiles] = useState(false);
	const [notice, setNotice] = useState("");
	const [panelNotice, setPanelNotice] = useState("");
	const [announcement, setAnnouncement] = useState("");
	const [showLatest, setShowLatest] = useState(false);
	const [copiedId, setCopiedId] = useState<string | null>(null);

	// Dialog states
	const [threadDialog, setThreadDialog] = useState<ThreadDialogState>(null);
	const [threadNameInput, setThreadNameInput] = useState("");
	const [dialogNotice, setDialogNotice] = useState("");
	const [dialogBusy, setDialogBusy] = useState(false);

	const [deleteTarget, setDeleteTarget] = useState<DeleteTargetState>(null);
	const [deleteError, setDeleteError] = useState("");
	const [deleteBusy, setDeleteBusy] = useState(false);

	const [resendTarget, setResendTarget] = useState<ResendTargetState>(null);
	const [resendingId, setResendingId] = useState<string | null>(null);
	const [resendError, setResendError] = useState("");

	const deleteTriggerRef = useRef<HTMLElement | null>(null);
	const restoreDeleteFocusRef = useRef(false);
	const threadNameRef = useRef<HTMLInputElement>(null);
	const wasDrawerOpenRef = useRef(false);
	const dragDepthRef = useRef(0);

	const conversationRef = useRef<HTMLElement>(null);
	const workspaceRef = useRef<HTMLDivElement>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const threadMenuRef = useRef<HTMLButtonElement>(null);
	const panelCloseRef = useRef<HTMLButtonElement>(null);

	const selectionRef = useRef(0);
	const currentIdRef = useRef(currentId);
	const readyRef = useRef(false);
	const draftsMapRef = useRef(new Map<string, string>());
	const fileDraftsMapRef = useRef(new Map<string, FileDraft>());
	const pendingMapRef = useRef(new Map<string, PendingSubmission | null>());
	const insertAttemptsRef = useRef(
		new Map<string, { body: { requestId: string; text: string; insertId: string }; sending: boolean }>(),
	);
	const deltaBufferRef = useRef<{ requestId: string; text: string; timer: number | undefined } | null>(null);
	const proposalLoadRef = useRef(0);
	const loadedOlderRef = useRef(false);

	currentIdRef.current = currentId;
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

	const updateScroll = useCallback(
		(follow: boolean) => {
			const el = conversationRef.current;
			if (!el) return;
			if (follow) el.scrollTop = el.scrollHeight;
			setShowLatest(!nearBottom());
		},
		[nearBottom],
	);

	// Fallback viewport height for browsers without 100dvh
	useEffect(() => {
		if (CSS.supports("height", "100dvh")) return;
		const viewport = window.visualViewport;
		const resizeChat = () => {
			if (viewport && viewport.scale !== 1) return;
			document.documentElement.style.setProperty("--chat-height", `${viewport?.height ?? window.innerHeight}px`);
		};
		(viewport ?? window).addEventListener("resize", resizeChat);
		resizeChat();
		return () => (viewport ?? window).removeEventListener("resize", resizeChat);
	}, []);

	// Sync document title
	useEffect(() => {
		document.title = `${currentTitle} | 个人助理`;
	}, [currentTitle]);

	// Check whether form-auth logout button should be visible
	useEffect(() => {
		let cancelled = false;
		void fetch(sessionPath("/auth/session"), { cache: "no-store" })
			.then((res) => {
				if (!cancelled && res.status === 204) setLogoutVisible(true);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, []);

	// Responsive docked sidebar handling + inert workspace on mobile drawer
	useEffect(() => {
		const mq = matchMedia("(min-width: 760px)");
		const onChange = () => {
			setDocked(mq.matches);
			setPanelOpen(mq.matches);
		};
		mq.addEventListener("change", onChange);
		return () => mq.removeEventListener("change", onChange);
	}, []);

	useEffect(() => {
		const drawer = panelOpen && !docked;
		if (workspaceRef.current) workspaceRef.current.inert = drawer;
		if (drawer) {
			panelCloseRef.current?.focus({ preventScroll: true });
		} else if (wasDrawerOpenRef.current) {
			threadMenuRef.current?.focus({ preventScroll: true });
		}
		wasDrawerOpenRef.current = drawer;
	}, [panelOpen, docked]);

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
		const onKeyDown = (event: globalThis.KeyboardEvent) => {
			if (
				event.key !== "Escape" ||
				event.defaultPrevented ||
				!panelOpen ||
				docked ||
				threadDialog ||
				deleteTarget ||
				resendTarget
			) {
				return;
			}
			event.preventDefault();
			setPanelOpen(false);
		};
		document.addEventListener("keydown", onKeyDown);
		const el = conversationRef.current;
		const onConversationClick = () => {
			if (panelOpen && !docked) setPanelOpen(false);
		};
		el?.addEventListener("click", onConversationClick);
		return () => {
			document.removeEventListener("keydown", onKeyDown);
			el?.removeEventListener("click", onConversationClick);
		};
	}, [panelOpen, docked, threadDialog, deleteTarget, resendTarget]);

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
			if (!docked) setPanelOpen(false);
			if (currentIdRef.current === id) return;
			if (inputText) draftsMapRef.current.set(currentIdRef.current, inputText);
			else draftsMapRef.current.delete(currentIdRef.current);

			selectionRef.current++;
			loadedOlderRef.current = false;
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
			setInserting(false);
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
		},
		[docked, inputText],
	);

	// Directory EventSource
	useEffect(() => {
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
		directory.addEventListener("directory", onDirectory);
		directory.addEventListener("goal-proposals", onProposals);
		return () => {
			directory.removeEventListener("directory", onDirectory);
			directory.removeEventListener("goal-proposals", onProposals);
			directory.close();
		};
	}, [loadTrackerProposals]);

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
				const follow = !readyRef.current || nearBottom();
				const prevScroll = conversationRef.current?.scrollTop ?? 0;

				clearDeltaBuffer();
				setReady(true);
				setConnectionState("online");
				setStoppingId(snapshot.stopping ?? null);
				setInsertionTarget(snapshot.insertionTarget ?? null);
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

				requestAnimationFrame(() => {
					if (!follow && conversationRef.current) conversationRef.current.scrollTop = prevScroll;
					updateScroll(follow);
				});
			};

			const onRequest = (event: MessageEvent<string>) => {
				if (stream !== nextStream) return;
				const follow = nearBottom();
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

				requestAnimationFrame(() => updateScroll(follow));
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
					const follow = nearBottom();
					setLiveDraft({ requestId: buf.requestId, text: buf.text });
					requestAnimationFrame(() => updateScroll(follow));
				}, 80);
			};

			const onActivity = (event: MessageEvent<string>) => {
				if (stream !== nextStream) return;
				const { requestId, label } = JSON.parse(event.data) as { requestId: string; label: string | null };
				const follow = nearBottom();
				setLiveActivity(label ? { requestId, label } : null);
				requestAnimationFrame(() => updateScroll(follow));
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
			nextStream.addEventListener("delta", onDelta);
			nextStream.addEventListener("activity", onActivity);
			nextStream.addEventListener("attachment-deleted", onAttachmentDeleted);
			nextStream.addEventListener("stopping", onStopping);
			nextStream.addEventListener("steering", onSteering);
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
	}, [currentId, loadTrackerProposals, nearBottom, updateScroll]);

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
			setPending(next);
			void submitPending(next);
			requestAnimationFrame(() => updateScroll(true));
		},
		[submitPending, updateScroll],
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
		inserting ||
		Boolean(fileDraft?.sending) ||
		(!inputText.trim() && !(fileDraft && fileDraft.items.length > 0));

	const pickerDisabled = !ready || archived || Boolean(pending) || inserting || Boolean(fileDraft?.sending);

	const insertDisabled =
		!ready ||
		archived ||
		Boolean(pending) ||
		inserting ||
		Boolean(fileDraft && fileDraft.items.length > 0) ||
		!inputText.trim() ||
		connectionState !== "online" ||
		stoppingId === insertionTarget;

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
		const el = workspaceRef.current;
		if (!el) return;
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
	}, [pickerDisabled, addFiles]);

	function handleComposerSubmit(event?: FormEvent) {
		event?.preventDefault();
		if (sendDisabled) return;
		if (fileDraft && fileDraft.items.length > 0) {
			void uploadDraftAndSend(fileDraft, inputText);
			return;
		}
		const text = inputText;
		setInputText("");
		startSubmission(text);
	}

	async function handleInsert() {
		if (insertDisabled || !insertionTarget) return;
		const id = currentIdRef.current;
		const selected = selectionRef.current;
		const requestId = insertionTarget;
		const text = inputText;
		let attempt = insertAttemptsRef.current.get(id);
		if (attempt?.body.requestId !== requestId || attempt?.body.text !== text) {
			attempt = { body: { requestId, text, insertId: newToken() }, sending: false };
			insertAttemptsRef.current.set(id, attempt);
		}
		attempt.sending = true;
		setInserting(true);
		setNotice("");
		try {
			const response = await postJson(`${threadApiPath(id)}/insert`, attempt.body);
			if (response.ok) {
				insertAttemptsRef.current.delete(id);
				if (currentIdRef.current === id) setInputText((prev) => (prev === text ? "" : prev));
				if (draftsMapRef.current.get(id) === text) draftsMapRef.current.delete(id);
			} else if (response.status === 409 || response.status === 400 || response.status === 413) {
				insertAttemptsRef.current.delete(id);
				const data = (await response.json().catch(() => ({}))) as { error?: string };
				if (selected === selectionRef.current) setNotice(data.error ?? "插入未完成。");
			} else if (selected === selectionRef.current) {
				setNotice("未收到插入回执，草稿仍在。请先查看回复状态。");
			}
		} catch {
			if (selected === selectionRef.current) setNotice("未收到插入回执，草稿仍在。请先查看回复状态。");
		} finally {
			attempt.sending = false;
			if (currentIdRef.current === id) setInserting(false);
		}
	}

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
		if (!docked) setPanelOpen(false);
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

	async function handleManageThread(action: "archive" | "restore") {
		const selected = selectionRef.current;
		if (action === "archive") setPanelNotice("");
		else setNotice("");
		try {
			await changeThread(`${threadApiPath(currentId)}/${action}`);
			if (action === "archive" && selected === selectionRef.current && !docked) setPanelOpen(false);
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
			setHasMore(Boolean(page.hasMore));
			if (page.oldestSeq !== undefined && page.oldestSeq !== null) setOldestSeq(page.oldestSeq);
			setRequests((prev) => {
				const existing = new Set(prev.map((r) => r.requestId));
				const added = page.requests.filter((r) => !existing.has(r.requestId));
				return added.length ? [...added, ...prev] : prev;
			});
			requestAnimationFrame(() => {
				if (selected !== selectionRef.current || !el) return;
				el.scrollTop = prevTop + (el.scrollHeight - prevHeight);
				updateScroll(false);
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
				setResendTarget(null);
				setAnnouncement(statusLabels.received);
				requestAnimationFrame(() => updateScroll(true));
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
		[archived, resendingId, resendTarget, updateScroll],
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

	const handleCopyReply = useCallback((requestId: string, text: string) => {
		if (!text || !navigator.clipboard) return;
		void navigator.clipboard.writeText(text).then(() => {
			setCopiedId(requestId);
			setTimeout(() => setCopiedId((prev) => (prev === requestId ? null : prev)), 1500);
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

	return (
		<div className="chat-shell" data-drawer={docked ? undefined : "true"}>
			<Sidebar
				open={panelOpen}
				panelCloseRef={panelCloseRef}
				threads={threads}
				currentId={currentId}
				currentTitle={currentTitle}
				archived={archived}
				continueDisabled={!ready || Boolean(pending) || archived || Boolean(fileDraft?.sending)}
				panelNotice={panelNotice}
				logoutVisible={logoutVisible}
				onClose={() => {
					setPanelOpen(false);
					threadMenuRef.current?.focus({ preventScroll: true });
				}}
				onSwitchThread={switchThread}
				onOpenThreadDialog={openThreadDialog}
				onArchiveThread={() => void handleManageThread("archive")}
			/>

			<div
				id="thread-scrim"
				aria-hidden="true"
				hidden={!(panelOpen && !docked)}
				onClick={() => setPanelOpen(false)}
			/>

			<div ref={workspaceRef} id="workspace" className="workspace">
				<header className="chat-topbar">
					<button
						ref={threadMenuRef}
						id="thread-menu"
						className="thread-menu"
						type="button"
						aria-controls="thread-panel"
						aria-expanded={panelOpen}
						aria-label="会话列表"
						title="会话列表"
						onClick={() => setPanelOpen((prev) => !prev)}
					>
						<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
							<rect x="3" y="4" width="18" height="16" rx="2" />
							<path d="M9 4v16" />
						</svg>
					</button>
					<h1 id="thread-title" title={currentTitle}>
						{currentTitle}
					</h1>
					<output id="connection" className="connection" data-state={connectionState}>
						{connectionState === "online" ? "已连接" : connectionState === "retrying" ? "正在重连" : "正在连接"}
					</output>
				</header>

				<main
					ref={conversationRef}
					id="conversation"
					aria-labelledby="thread-title"
					tabIndex={-1}
					onScroll={() => updateScroll(false)}
				>
					<MessageList
						currentId={currentId}
						ready={ready}
						archived={archived}
						requests={requests}
						hasMore={hasMore}
						oldestSeq={oldestSeq}
						loadingOlder={loadingOlder}
						olderError={olderError}
						liveDraft={liveDraft}
						liveActivity={liveActivity}
						pending={pending}
						submitting={submitting}
						resendingId={resendingId}
						copiedId={copiedId}
						threadLinksByRequest={threadLinksByRequest}
						proposals={proposals}
						onLoadOlder={() => void handleLoadOlder()}
						onDeleteAttachmentClick={handleDeleteAttachmentClick}
						onCopyReply={handleCopyReply}
						onResendClick={handleResendClick}
						onSwitchThread={switchThread}
						onConfirmThreadLink={handleConfirmThreadLink}
						onDecideProposal={handleDecideProposal}
						onRetryPending={(attempt) => void submitPending(attempt)}
					/>
				</main>

				<Composer
					archived={archived}
					showLatest={showLatest}
					inputText={inputText}
					fileDraft={fileDraft}
					draftOpen={draftOpen}
					insertionTarget={insertionTarget}
					activeId={activeId}
					stoppingId={stoppingId}
					sendDisabled={sendDisabled}
					pickerDisabled={pickerDisabled}
					insertDisabled={insertDisabled}
					stopDisabled={stopDisabled}
					hasPending={Boolean(pending)}
					notice={notice}
					announcement={announcement}
					fileInputRef={fileInputRef}
					onJumpLatest={() => {
						conversationRef.current?.focus({ preventScroll: true });
						updateScroll(true);
					}}
					onRestoreThread={() => void handleManageThread("restore")}
					onInputChange={setInputText}
					onSubmit={handleComposerSubmit}
					onAddFiles={addFiles}
					onToggleDraftOpen={setDraftOpen}
					onRemoveDraftItem={handleRemoveDraftItem}
					onInsert={() => void handleInsert()}
					onStop={() => void handleStop()}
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
				resendTarget={resendTarget}
				resendError={resendError}
				resendingId={resendingId}
				onCloseResendDialog={() => {
					if (!resendingId) setResendTarget(null);
				}}
				onConfirmResend={(requestId, includeAttachments) => void executeResend(requestId, includeAttachments)}
			/>
		</div>
	);
}
