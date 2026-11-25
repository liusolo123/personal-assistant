import { useTheme } from "./theme.ts";

type TopbarProps = {
	current: "goals" | "memory";
};

export function Topbar({ current }: TopbarProps) {
	const { label, cycleTheme } = useTheme();
	return (
		<header className="topbar">
			<div className="topbar-inner">
				<div className="topbar-brand">
					<svg
						aria-hidden="true"
						className="topbar-mark"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.7"
						strokeLinecap="round"
						strokeLinejoin="round"
					>
						<path d="M3 5.5h13v9H9l-3 3v-3H3z" />
						<path d="M11 18h5l2.5 2.5V18H21V9.5h-2" />
					</svg>
					<span className="topbar-name">个人助理</span>
					<nav className="topbar-nav" aria-label="管理页面">
						<a className="nav-tab" href="/goals" aria-current={current === "goals" ? "page" : undefined}>
							目标与追踪
						</a>
						<a className="nav-tab" href="/memory" aria-current={current === "memory" ? "page" : undefined}>
							长期记忆
						</a>
					</nav>
				</div>
				<div className="topbar-actions">
					<button
						type="button"
						id="theme-toggle"
						className="btn btn-ghost"
						aria-label={`切换外观，当前：${label}`}
						title={`外观：${label}`}
						onClick={cycleTheme}
					>
						外观：{label}
					</button>
					<a className="back-link" href="/">
						返回会话
					</a>
				</div>
			</div>
		</header>
	);
}
