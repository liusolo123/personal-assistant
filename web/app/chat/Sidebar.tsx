import type { MouseEvent, RefObject } from "react";
import { sessionPath, sessionToken } from "../shared/session.ts";
import { useTheme } from "../shared/theme.ts";
import type { ThreadRow } from "./types.ts";

export type AppView = "chat" | "goals" | "tasks" | "memory" | "admin";

type SidebarProps = {
	open: boolean;
	activeView: AppView;
	panelCloseRef: RefObject<HTMLButtonElement | null>;
	threads: ThreadRow[];
	currentId: string;
	continueDisabled: boolean;
	panelNotice: string;
	logoutVisible: boolean;
	isAdmin: boolean;
	unreadByThread?: Record<string, number>;
	onClose: () => void;
	onNavigate: (view: "goals" | "tasks" | "memory" | "admin") => void;
	onSwitchThread: (id: string, title?: string) => void;
	onOpenThreadDialog: (
		action: "create" | "continue" | "rename",
		title: string,
		initial?: string,
		thread?: ThreadRow,
	) => void;
	onArchiveThread: (thread: ThreadRow) => void;
};

export function Sidebar({
	open,
	activeView,
	panelCloseRef,
	threads,
	currentId,
	continueDisabled,
	panelNotice,
	logoutVisible,
	isAdmin,
	unreadByThread,
	onClose,
	onNavigate,
	onSwitchThread,
	onOpenThreadDialog,
	onArchiveThread,
}: SidebarProps) {
	const { label: themeLabel, cycleTheme } = useTheme();
	const activeThreadRows = threads.filter(({ state }) => state === "active");
	const archivedThreadRows = threads.filter(({ state }) => state === "archived");
	const isChat = activeView === "chat";

	function handleNavClick(event: MouseEvent<HTMLAnchorElement>, target: "goals" | "tasks" | "memory" | "admin") {
		if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
		event.preventDefault();
		onNavigate(target);
	}

	function renderAction(thread: ThreadRow, action: "continue" | "rename" | "archive") {
		const label = action === "continue" ? "延续到旁聊" : action === "rename" ? "改名" : "归档";
		return (
			<button
				type="button"
				className="thread-action"
				data-action={action}
				data-thread-id={thread.id}
				data-danger={action === "archive" ? "true" : undefined}
				aria-label={`${label}：${thread.title}`}
				title={label}
				disabled={action === "continue" && thread.id === currentId && continueDisabled}
				onClick={() => {
					if (action === "archive") onArchiveThread(thread);
					else onOpenThreadDialog(action, label, action === "rename" ? thread.title : undefined, thread);
				}}
			>
				{action === "continue" && (
					<svg
						aria-hidden="true"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.7"
						strokeLinecap="round"
						strokeLinejoin="round"
					>
						<path d="M5 5v5a5 5 0 0 0 5 5h9m-5-5 5 5-5 5" />
					</svg>
				)}
				{action === "rename" && (
					<svg
						aria-hidden="true"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.7"
						strokeLinecap="round"
						strokeLinejoin="round"
					>
						<path d="m14.5 5.5 4 4M4 20l3.5-.8L19 7.7a1.4 1.4 0 0 0 0-2L16.3 4a1.4 1.4 0 0 0-2 0L4 14.5V20Z" />
					</svg>
				)}
				{action === "archive" && (
					<svg
						aria-hidden="true"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.7"
						strokeLinecap="round"
						strokeLinejoin="round"
					>
						<path d="M4 7h16v13H4zM3 3h18v4H3zm6 8h6" />
					</svg>
				)}
			</button>
		);
	}

	return (
		<nav id="thread-panel" aria-label="会话列表" hidden={!open}>
			<div className="panel-brand">
				<svg aria-hidden="true" className="topbar-mark" viewBox="0 0 256 256">
					<defs>
						<mask id="clio-sidebar-c" maskUnits="userSpaceOnUse" x="-100" y="-100" width="200" height="200">
							<rect x="-100" y="-100" width="200" height="200" fill="#FFFFFF" />
							<g transform="rotate(-28)">
								<path
									d="M 68 0 A 68 21 0 0 1 -68 0"
									fill="none"
									stroke="#000000"
									strokeWidth="15"
									strokeLinecap="round"
								/>
							</g>
							<circle cx="52" cy="-28" r="15" fill="#000000" />
						</mask>
						<mask id="clio-sidebar-o" maskUnits="userSpaceOnUse" x="-100" y="-100" width="200" height="200">
							<rect x="-100" y="-100" width="200" height="200" fill="#FFFFFF" />
							<circle cx="52" cy="-28" r="15" fill="#000000" />
						</mask>
					</defs>
					<g transform="translate(128, 130) scale(1.48)">
						<g mask="url(#clio-sidebar-o)">
							<g transform="rotate(-28)">
								<path
									d="M -68 0 A 68 21 0 0 1 68 0"
									fill="none"
									stroke="currentColor"
									strokeWidth="6.5"
									strokeLinecap="round"
								/>
							</g>
						</g>
						<path
							d="M 29.44 32.70 A 44 44 0 1 1 29.44 -32.70 L 16.06 -17.84 A 24 24 0 1 0 16.06 17.84 Z"
							fill="currentColor"
							mask="url(#clio-sidebar-c)"
						/>
						<g mask="url(#clio-sidebar-o)">
							<g transform="rotate(-28)">
								<path
									d="M 68 0 A 68 21 0 0 1 -68 0"
									fill="none"
									stroke="currentColor"
									strokeWidth="6.5"
									strokeLinecap="round"
								/>
							</g>
						</g>
						<path
							d="M 52 -41.5 Q 52 -30.2 65.5 -28 Q 52 -25.8 52 -14.5 Q 52 -25.8 38.5 -28 Q 52 -30.2 52 -41.5 Z"
							fill="currentColor"
						/>
					</g>
				</svg>
				<span>Clio</span>
				<button
					ref={panelCloseRef}
					id="thread-panel-close"
					className="thread-menu"
					type="button"
					aria-label="关闭会话侧栏"
					title="关闭会话侧栏"
					onClick={onClose}
				>
					<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
						<path d="m6 6 12 12M18 6 6 18" />
					</svg>
				</button>
			</div>

			<div className="panel-scroll">
				<div className="panel-heading">
					<h2>会话</h2>
					<button
						type="button"
						id="create-thread"
						className="panel-action"
						onClick={() => onOpenThreadDialog("create", "新建旁聊")}
					>
						<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
							<path d="M12 5v14M5 12h14" />
						</svg>
						新建旁聊
					</button>
				</div>

				<ul id="active-threads" className="thread-list">
					{activeThreadRows.map((thread) => {
						const selected = isChat && thread.id === currentId;
						return (
							<li key={thread.id}>
								<div
									className="thread-row-shell"
									data-thread-id={thread.id}
									data-current={selected ? "true" : undefined}
								>
									<button
										type="button"
										className="thread-row"
										data-thread-id={thread.id}
										data-kind={thread.id === "main" ? "main" : "side"}
										data-busy={thread.busy ? "true" : undefined}
										aria-current={selected ? "true" : undefined}
										title={thread.busy ? `${thread.title}（回复中）` : thread.title}
										onClick={() => onSwitchThread(thread.id, thread.title)}
									>
										<span className="thread-row-title">{thread.title}</span>
										{(unreadByThread?.[thread.id] ?? 0) > 0 && (
											<span className="unread-dot" aria-hidden="true" title="有未读通知" />
										)}
										{thread.busy && <span className="thread-row-busy">回复中</span>}
									</button>
									{isChat && (
										<div className="thread-item-actions">
											{renderAction(thread, "continue")}
											{thread.id !== "main" && (
												<>
													{renderAction(thread, "rename")}
													{renderAction(thread, "archive")}
												</>
											)}
										</div>
									)}
								</div>
							</li>
						);
					})}
				</ul>

				<details id="archives" hidden={archivedThreadRows.length === 0}>
					<summary>已归档 ({archivedThreadRows.length})</summary>
					<ul id="archived-threads" className="thread-list">
						{archivedThreadRows.map((thread) => (
							<li key={thread.id}>
								<button
									type="button"
									className="thread-row"
									data-thread-id={thread.id}
									data-kind="side"
									aria-current={isChat && thread.id === currentId ? "true" : undefined}
									title={thread.title}
									onClick={() => onSwitchThread(thread.id, thread.title)}
								>
									<span className="thread-row-title">{thread.title}</span>
								</button>
							</li>
						))}
					</ul>
				</details>

				<output id="panel-notice" className="notice" hidden={!panelNotice}>
					{panelNotice}
				</output>
			</div>

			<ul className="panel-links">
				<li>
					<a
						className="panel-action goal-link"
						href="/goals"
						aria-current={activeView === "goals" ? "page" : undefined}
						onClick={(event) => handleNavClick(event, "goals")}
					>
						<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
							<circle cx="12" cy="12" r="8" />
							<circle cx="12" cy="12" r="4" />
							<path d="M12 11v2" />
						</svg>
						目标
					</a>
				</li>
				<li>
					<a
						className="panel-action tasks-link"
						href="/tasks"
						aria-current={activeView === "tasks" ? "page" : undefined}
						onClick={(event) => handleNavClick(event, "tasks")}
					>
						<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
							<circle cx="12" cy="12" r="8" />
							<path d="M12 8v4l2.5 2.5" />
						</svg>
						定时任务
					</a>
				</li>
				<li>
					<a
						className="panel-action memory-link"
						href="/memory"
						aria-current={activeView === "memory" ? "page" : undefined}
						onClick={(event) => handleNavClick(event, "memory")}
					>
						<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
							<path d="M5 4h14v16H5zM9 4v16m3-11h4m-4 4h4" />
						</svg>
						长期记忆
					</a>
				</li>
				{isAdmin && (
					<li>
						<a
							className="panel-action admin-link"
							href="/admin"
							aria-current={activeView === "admin" ? "page" : undefined}
							onClick={(event) => handleNavClick(event, "admin")}
						>
							<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
								<path d="M12 3 4 7v5c0 5 3.5 8.5 8 9.5 4.5-1 8-4.5 8-9.5V7l-8-4Z" />
								<path d="M9.5 12.5 11 14l3.5-3.5" />
							</svg>
							管理后台
						</a>
					</li>
				)}
				<li>
					<button
						type="button"
						id="theme-toggle"
						className="panel-action"
						aria-label={`切换外观，当前：${themeLabel}`}
						onClick={cycleTheme}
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
							<circle cx="12" cy="12" r="4" />
							<path d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4m11.4-11.4 1.4-1.4" />
						</svg>
						外观：{themeLabel}
					</button>
				</li>
				<li id="web-logout" hidden={!logoutVisible}>
					<form
						action={sessionPath("/logout")}
						method="post"
						onSubmit={() => {
							const token = sessionToken();
							if (!token) return;
							try {
								localStorage.setItem("assistant-session-changed", `logout:${token}`);
							} catch {
								// Ignore unavailable storage.
							}
						}}
					>
						<button type="submit" className="panel-action">
							<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
								<path d="M10 5H5v14h5m2-7h8m-4-4 4 4-4 4" />
							</svg>
							退出登录
						</button>
					</form>
				</li>
			</ul>
		</nav>
	);
}
