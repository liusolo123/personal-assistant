import { useCallback, useEffect, useRef, useState } from "react";
import { AdminApp } from "./admin/AdminApp.tsx";
import { ChatApp, type ChatCommands, type ChatSidebarState } from "./chat/ChatApp.tsx";
import { type AppView, Sidebar } from "./chat/Sidebar.tsx";
import type { NotificationSummary, ThreadRow } from "./chat/types.ts";
import { GoalsApp } from "./goals/GoalsApp.tsx";
import { MemoryApp } from "./memory/MemoryApp.tsx";
import { sessionPath } from "./shared/session.ts";
import { TasksApp } from "./tasks/TasksApp.tsx";

function readView(pathname: string): AppView {
	if (pathname === "/goals") return "goals";
	if (pathname === "/tasks") return "tasks";
	if (pathname === "/memory") return "memory";
	if (pathname === "/admin") return "admin";
	return "chat";
}

function viewPath(view: AppView): string {
	if (view === "goals") return "/goals";
	if (view === "tasks") return "/tasks";
	if (view === "memory") return "/memory";
	if (view === "admin") return "/admin";
	return "/";
}

export function App() {
	const [view, setView] = useState<AppView>(() => readView(window.location.pathname));
	const [docked, setDocked] = useState(() => matchMedia("(min-width: 760px)").matches);
	const [panelOpen, setPanelOpen] = useState(false);
	const [logoutVisible, setLogoutVisible] = useState(false);
	const [isAdmin, setIsAdmin] = useState(false);
	const [notifications, setNotifications] = useState<NotificationSummary>({ unreadTotal: 0, byThread: {} });
	const [tasksRefreshToken, setTasksRefreshToken] = useState(0);
	const [chatState, setChatState] = useState<ChatSidebarState>({
		threads: [{ id: "main", title: "主会话", state: "active" }],
		currentId: "main",
		currentTitle: "主会话",
		archived: false,
		continueDisabled: true,
		panelNotice: "",
		connectionState: "connecting",
	});

	const viewRef = useRef<AppView>(view);
	viewRef.current = view;

	const commandsRef = useRef<ChatCommands | null>(null);
	const leaveGuardRef = useRef<((proceed: () => void) => boolean) | null>(null);
	const workspaceRef = useRef<HTMLDivElement>(null);
	const pageScrollRef = useRef<HTMLDivElement>(null);
	const threadMenuRef = useRef<HTMLButtonElement>(null);
	const panelCloseRef = useRef<HTMLButtonElement>(null);
	const wasDrawerOpenRef = useRef(false);

	const registerLeaveGuard = useCallback((guard: ((proceed: () => void) => boolean) | null) => {
		leaveGuardRef.current = guard;
	}, []);

	const runWithLeaveGuard = useCallback((action: () => void) => {
		const guard = leaveGuardRef.current;
		if (!guard) {
			action();
			return;
		}
		setPanelOpen(false);
		if (guard(action)) action();
	}, []);

	const navigateToView = useCallback((nextView: AppView, hash = "") => {
		const nextUrl = `${viewPath(nextView)}${hash}`;
		if (window.location.pathname !== viewPath(nextView) || window.location.hash !== hash) {
			window.history.pushState(null, "", nextUrl);
		}
		setView(nextView);
		pageScrollRef.current?.scrollTo(0, 0);
	}, []);

	const handleNavigateChat = useCallback(() => {
		setPanelOpen(false);
		if (viewRef.current !== "chat") navigateToView("chat");
	}, [navigateToView]);

	const handleDismissDrawer = useCallback(() => {
		if (!docked) setPanelOpen(false);
	}, [docked]);

	// Fallback viewport height for browsers without 100dvh
	useEffect(() => {
		if (CSS.supports("height", "100dvh")) return;
		const viewport = window.visualViewport;
		const resizeApp = () => {
			if (viewport && viewport.scale !== 1) return;
			document.documentElement.style.setProperty("--chat-height", `${viewport?.height ?? window.innerHeight}px`);
		};
		(viewport ?? window).addEventListener("resize", resizeApp);
		resizeApp();
		return () => (viewport ?? window).removeEventListener("resize", resizeApp);
	}, []);

	// Sync document title
	useEffect(() => {
		if (view === "goals") document.title = "目标与追踪 | Clio";
		else if (view === "tasks") document.title = "定时任务 | Clio";
		else if (view === "memory") document.title = "长期记忆 | Clio";
		else if (view === "admin") document.title = "管理后台 | Clio";
		else document.title = `${chatState.currentTitle} | Clio`;
	}, [view, chatState.currentTitle]);

	// Load initial unread notification summary
	useEffect(() => {
		let cancelled = false;
		void fetch(sessionPath("/api/notifications"), { cache: "no-store" })
			.then((res) => (res.ok ? (res.json() as Promise<NotificationSummary>) : undefined))
			.then((data) => {
				if (!cancelled && data) setNotifications({ unreadTotal: data.unreadTotal, byThread: data.byThread });
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, []);

	// Automatically mark notifications read when viewing the target thread
	useEffect(() => {
		if (view !== "chat") return;
		const threadId = chatState.currentId;
		if ((notifications.byThread[threadId] ?? 0) <= 0) return;
		void fetch(sessionPath("/api/notifications/read"), {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ threadId }),
		})
			.then((res) => (res.ok ? (res.json() as Promise<NotificationSummary>) : undefined))
			.then((data) => {
				if (data) setNotifications({ unreadTotal: data.unreadTotal, byThread: data.byThread });
			})
			.catch(() => {});
	}, [view, chatState.currentId, notifications.byThread]);

	const handleNotificationsChange = useCallback((summary: NotificationSummary) => {
		setNotifications({ unreadTotal: summary.unreadTotal, byThread: summary.byThread });
	}, []);

	const handleTasksChange = useCallback(() => {
		setTasksRefreshToken((prev) => prev + 1);
	}, []);

	// Check whether form-auth logout button and admin nav should be visible
	useEffect(() => {
		let cancelled = false;
		void fetch(sessionPath("/auth/session"), { cache: "no-store" })
			.then((res) => {
				if (!cancelled && res.status === 204) setLogoutVisible(true);
			})
			.catch(() => {});
		void fetch(sessionPath("/api/session"), { cache: "no-store" })
			.then((res) => (res.ok ? (res.json() as Promise<{ isAdmin?: boolean }>) : undefined))
			.then((data) => {
				if (!cancelled && data) setIsAdmin(Boolean(data.isAdmin));
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, []);

	// Responsive docked vs drawer sidebar
	useEffect(() => {
		const mq = matchMedia("(min-width: 760px)");
		const onChange = () => {
			setDocked(mq.matches);
			if (!mq.matches) setPanelOpen(false);
		};
		mq.addEventListener("change", onChange);
		return () => mq.removeEventListener("change", onChange);
	}, []);

	// Mobile drawer inert & focus management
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

	// Escape closes open sidebar when no modal dialog is open
	useEffect(() => {
		const onKeyDown = (event: globalThis.KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented || !panelOpen || document.querySelector("dialog[open]")) {
				return;
			}
			event.preventDefault();
			setPanelOpen(false);
			threadMenuRef.current?.focus({ preventScroll: true });
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [panelOpen]);

	// Browser back/forward navigation across views
	useEffect(() => {
		const onPopState = () => {
			const nextView = readView(window.location.pathname);
			if (nextView === viewRef.current) return;
			const nextUrl = `${window.location.pathname}${window.location.hash}`;
			const guard = leaveGuardRef.current;
			if (guard) {
				window.history.pushState(null, "", viewPath(viewRef.current));
				setPanelOpen(false);
				if (
					guard(() => {
						window.history.pushState(null, "", nextUrl);
						setView(nextView);
						pageScrollRef.current?.scrollTo(0, 0);
					})
				) {
					window.history.pushState(null, "", nextUrl);
					setView(nextView);
					pageScrollRef.current?.scrollTo(0, 0);
				}
				return;
			}
			setPanelOpen(false);
			setView(nextView);
			pageScrollRef.current?.scrollTo(0, 0);
		};
		window.addEventListener("popstate", onPopState);
		return () => window.removeEventListener("popstate", onPopState);
	}, []);

	function handleSidebarNavigate(target: "goals" | "tasks" | "memory" | "admin") {
		if (target === view) {
			setPanelOpen(false);
			if (target === "goals" && window.location.hash && window.location.hash !== "#/") {
				window.location.hash = "/";
			}
			return;
		}
		runWithLeaveGuard(() => {
			setPanelOpen(false);
			navigateToView(target);
		});
	}

	function handleSidebarSwitchThread(id: string, title?: string) {
		if (view !== "chat") {
			runWithLeaveGuard(() => {
				setPanelOpen(false);
				commandsRef.current?.switchThread(id, title);
				navigateToView("chat");
			});
			return;
		}
		setPanelOpen(false);
		commandsRef.current?.switchThread(id, title);
	}

	function handleSidebarOpenThreadDialog(
		action: "create" | "continue" | "rename",
		title: string,
		initial?: string,
		thread?: ThreadRow,
	) {
		if (view !== "chat") {
			runWithLeaveGuard(() => {
				setPanelOpen(false);
				commandsRef.current?.openThreadDialog(action, title, initial);
			});
			return;
		}
		setPanelOpen(false);
		if (thread && thread.id !== chatState.currentId) commandsRef.current?.switchThread(thread.id, thread.title);
		commandsRef.current?.openThreadDialog(action, title, initial);
	}

	function handleSidebarArchiveThread(thread: ThreadRow) {
		setPanelOpen(false);
		commandsRef.current?.archiveThread(thread.id);
	}

	const activeTitle =
		view === "goals"
			? "目标与追踪"
			: view === "tasks"
				? "定时任务"
				: view === "memory"
					? "长期记忆"
					: view === "admin"
						? "管理后台"
						: chatState.currentTitle;

	const connectionLabel =
		chatState.connectionState === "online"
			? "已连接"
			: chatState.connectionState === "retrying"
				? "正在重连"
				: "正在连接";

	return (
		<div className="chat-shell" data-drawer={docked ? undefined : "true"}>
			<Sidebar
				open={panelOpen}
				activeView={view}
				panelCloseRef={panelCloseRef}
				threads={chatState.threads}
				currentId={chatState.currentId}
				continueDisabled={chatState.continueDisabled}
				panelNotice={chatState.panelNotice}
				logoutVisible={logoutVisible}
				isAdmin={isAdmin}
				unreadByThread={notifications.byThread}
				onClose={() => {
					setPanelOpen(false);
					threadMenuRef.current?.focus({ preventScroll: true });
				}}
				onNavigate={handleSidebarNavigate}
				onSwitchThread={handleSidebarSwitchThread}
				onOpenThreadDialog={handleSidebarOpenThreadDialog}
				onArchiveThread={handleSidebarArchiveThread}
			/>

			<div
				id="thread-scrim"
				aria-hidden="true"
				hidden={!(panelOpen && !docked)}
				onClick={() => setPanelOpen(false)}
			/>

			<div ref={workspaceRef} id="workspace" className="workspace">
				<div className="floating-topbar">
					<div className="floating-left">
						<button
							ref={threadMenuRef}
							id="thread-menu"
							className="float-btn float-btn-circle"
							type="button"
							aria-controls="thread-panel"
							aria-expanded={panelOpen}
							aria-label="导航侧栏"
							data-tooltip="导航侧栏"
							data-tooltip-align="left"
							onClick={() => setPanelOpen((prev) => !prev)}
						>
							<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
								<rect x="3" y="4" width="18" height="16" rx="2" />
								<path d="M9 4v16" />
							</svg>
							{notifications.unreadTotal > 0 && <span className="float-menu-dot" aria-hidden="true" />}
						</button>
						<div
							className="float-btn float-btn-square float-title"
							data-tooltip={activeTitle}
							data-tooltip-align="left"
						>
							{view === "chat" && (
								<h1 id="thread-title" title={chatState.currentTitle}>
									{chatState.currentTitle}
								</h1>
							)}
							{view === "goals" && <h1 id="page-title">目标与追踪</h1>}
							{view === "tasks" && <h1 id="tasks-title">定时任务</h1>}
							{view === "memory" && <h1 id="memory-title">长期记忆</h1>}
							{view === "admin" && <h1 id="admin-title">管理后台</h1>}
						</div>
					</div>
					{view === "chat" && (
						<div className="floating-right">
							<button
								id="persona-btn"
								className="float-btn float-btn-circle"
								type="button"
								aria-label="角色设定"
								data-tooltip="角色设定"
								data-tooltip-align="right"
								onClick={() => commandsRef.current?.openPersona()}
							>
								<svg
									aria-hidden="true"
									viewBox="0 0 24 24"
									fill="none"
									stroke="currentColor"
									strokeWidth="1.7"
									strokeLinecap="round"
									strokeLinejoin="round"
								>
									<circle cx="12" cy="8" r="3.2" />
									<path d="M5.5 19.5c0-3 2.9-5 6.5-5s6.5 2 6.5 5" />
									<path d="M18.5 5.5v3m-1.5-1.5h3" />
								</svg>
							</button>
							<output
								id="connection"
								className="float-btn float-btn-circle float-connection"
								data-state={chatState.connectionState}
								aria-label={`连接状态：${connectionLabel}`}
								data-tooltip={connectionLabel}
								data-tooltip-align="right"
							>
								<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
									<path d="M5 12.55a11 11 0 0 1 14.08 0" />
									<path d="M8.53 16.11a6 6 0 0 1 6.95 0" />
									<circle cx="12" cy="19.5" r="1" fill="currentColor" stroke="none" />
								</svg>
								<span className="float-badge-dot" aria-hidden="true" />
								<span className="sr-only">{connectionLabel}</span>
							</output>
						</div>
					)}
				</div>

				<ChatApp
					active={view === "chat"}
					commandsRef={commandsRef}
					onStateChange={setChatState}
					onNavigateChat={handleNavigateChat}
					onDismissDrawer={handleDismissDrawer}
					onNotificationsChange={handleNotificationsChange}
					onTasksChange={handleTasksChange}
				/>

				{view !== "chat" && (
					<div ref={pageScrollRef} className="page-scroll" data-view={view}>
						{view === "goals" && <GoalsApp />}
						{view === "tasks" && <TasksApp refreshToken={tasksRefreshToken} />}
						{view === "memory" && <MemoryApp registerLeaveGuard={registerLeaveGuard} />}
						{view === "admin" && <AdminApp isAdmin={isAdmin} />}
					</div>
				)}
			</div>
		</div>
	);
}
