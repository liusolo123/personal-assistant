import { useCallback, useEffect, useState } from "react";
import { sessionPath } from "../shared/session.ts";
import "./tasks.css";
import type { JobRunItem, JobSchedule, ScheduledJobItem, TasksSnapshot } from "./types.ts";

const weekdayOptions = [
	{ value: 1, label: "周一" },
	{ value: 2, label: "周二" },
	{ value: 3, label: "周三" },
	{ value: 4, label: "周四" },
	{ value: 5, label: "周五" },
	{ value: 6, label: "周六" },
	{ value: 7, label: "周日" },
];

const dateTimeFormat = new Intl.DateTimeFormat("zh-CN", {
	month: "2-digit",
	day: "2-digit",
	hour: "2-digit",
	minute: "2-digit",
	hourCycle: "h23",
});

type EditDraft = {
	title: string;
	kind: JobSchedule["kind"];
	runAt: string;
	time: string;
	weekdays: number[];
	dayOfMonth: number;
	body: string;
};

type TasksAppProps = {
	refreshToken: number;
};

export function TasksApp({ refreshToken }: TasksAppProps) {
	const [snapshot, setSnapshot] = useState<TasksSnapshot | null>(null);
	const [loading, setLoading] = useState(true);
	const [notice, setNotice] = useState("");
	const [busyId, setBusyId] = useState<string | null>(null);
	const [editingId, setEditingId] = useState<string | null>(null);
	const [draft, setDraft] = useState<EditDraft | null>(null);
	const [expandedRunsId, setExpandedRunsId] = useState<string | null>(null);
	const [runsByJob, setRunsByJob] = useState<Record<string, JobRunItem[]>>({});

	const loadTasks = useCallback(async () => {
		try {
			const res = await fetch(sessionPath("/api/tasks"), { cache: "no-store" });
			if (!res.ok) {
				setNotice("无法加载定时任务列表。");
				return;
			}
			const data = (await res.json()) as TasksSnapshot;
			setSnapshot(data);
		} catch {
			setNotice("网络异常，无法加载定时任务列表。");
		} finally {
			setLoading(false);
		}
	}, []);

	const loadRuns = useCallback(async (jobId: string) => {
		try {
			const res = await fetch(sessionPath(`/api/tasks/${encodeURIComponent(jobId)}/runs`), { cache: "no-store" });
			if (!res.ok) return;
			const data = (await res.json()) as { runs: JobRunItem[] };
			setRunsByJob((prev) => ({ ...prev, [jobId]: data.runs }));
		} catch {
			// Ignore transient run fetch failure.
		}
	}, []);

	useEffect(() => {
		void refreshToken;
		void loadTasks();
	}, [loadTasks, refreshToken]);

	useEffect(() => {
		void refreshToken;
		if (expandedRunsId) void loadRuns(expandedRunsId);
	}, [expandedRunsId, loadRuns, refreshToken]);

	function startEdit(job: ScheduledJobItem) {
		setNotice("");
		setEditingId(job.id);
		setDraft({
			title: job.title,
			kind: job.schedule.kind,
			runAt: job.schedule.kind === "once" ? job.schedule.runAt : "",
			time: job.schedule.kind === "once" ? "09:00" : job.schedule.time,
			weekdays: job.schedule.kind === "weekly" ? [...job.schedule.weekdays] : [5],
			dayOfMonth: job.schedule.kind === "monthly" ? job.schedule.dayOfMonth : 1,
			body: job.mode === "agent_run" ? (job.prompt ?? "") : (job.reminderText ?? ""),
		});
	}

	async function saveEdit(job: ScheduledJobItem) {
		if (!draft) return;
		const schedule: JobSchedule =
			draft.kind === "once"
				? { kind: "once", runAt: draft.runAt }
				: draft.kind === "daily"
					? { kind: "daily", time: draft.time }
					: draft.kind === "weekly"
						? { kind: "weekly", weekdays: draft.weekdays, time: draft.time }
						: { kind: "monthly", dayOfMonth: draft.dayOfMonth, time: draft.time };
		setBusyId(job.id);
		setNotice("");
		try {
			const payload =
				job.mode === "agent_run"
					? { title: draft.title, schedule, prompt: draft.body }
					: { title: draft.title, schedule, reminderText: draft.body };
			const res = await fetch(sessionPath(`/api/tasks/${encodeURIComponent(job.id)}`), {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload),
			});
			const data = (await res.json()) as { error?: string };
			if (!res.ok) {
				setNotice(data.error ?? "保存失败。");
				return;
			}
			setEditingId(null);
			setDraft(null);
			setNotice("已保存定时任务修改。");
			await loadTasks();
		} finally {
			setBusyId(null);
		}
	}

	async function toggleStatus(job: ScheduledJobItem) {
		const nextStatus = job.status === "active" ? "paused" : "active";
		setBusyId(job.id);
		setNotice("");
		try {
			const res = await fetch(sessionPath(`/api/tasks/${encodeURIComponent(job.id)}`), {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ status: nextStatus }),
			});
			const data = (await res.json()) as { error?: string };
			if (!res.ok) {
				setNotice(data.error ?? "操作失败。");
				return;
			}
			setNotice(nextStatus === "paused" ? `已暂停「${job.title}」。` : `已恢复「${job.title}」。`);
			await loadTasks();
		} finally {
			setBusyId(null);
		}
	}

	async function handleRunNow(job: ScheduledJobItem) {
		setBusyId(job.id);
		setNotice("");
		try {
			const res = await fetch(sessionPath(`/api/tasks/${encodeURIComponent(job.id)}/run`), {
				method: "POST",
			});
			const data = (await res.json()) as { error?: string };
			if (!res.ok) {
				setNotice(data.error ?? "试跑启动失败。");
				return;
			}
			setNotice(`已启动「${job.title}」手动试跑，完成后将把汇报发送到主会话。`);
			await loadTasks();
			if (expandedRunsId === job.id) await loadRuns(job.id);
		} finally {
			setBusyId(null);
		}
	}

	async function handleDelete(job: ScheduledJobItem) {
		setBusyId(job.id);
		setNotice("");
		try {
			const res = await fetch(sessionPath(`/api/tasks/${encodeURIComponent(job.id)}`), {
				method: "DELETE",
			});
			if (!res.ok) {
				const data = (await res.json()) as { error?: string };
				setNotice(data.error ?? "删除失败。");
				return;
			}
			if (editingId === job.id) {
				setEditingId(null);
				setDraft(null);
			}
			setNotice(`已删除「${job.title}」。`);
			await loadTasks();
		} finally {
			setBusyId(null);
		}
	}

	function toggleRuns(jobId: string) {
		if (expandedRunsId === jobId) {
			setExpandedRunsId(null);
			return;
		}
		setExpandedRunsId(jobId);
		void loadRuns(jobId);
	}

	const jobs = snapshot?.jobs ?? [];
	const activeCount = jobs.filter((job) => job.status === "active").length;

	return (
		<div className="tasks-shell">
			<main className="tasks-page" aria-label="定时任务管理">
				<header className="tasks-header">
					<div>
						<h1>定时任务</h1>
						<p>在对话中直接交代周期研究或定时提醒，任务完成后默认向主会话汇报。</p>
					</div>
					{snapshot && (
						<span className="tasks-stats">
							已启用 {activeCount} / {snapshot.activeLimit} · 时区 {snapshot.timeZone}
						</span>
					)}
				</header>

				{notice && (
					<output className="tasks-notice" aria-live="polite">
						{notice}
					</output>
				)}

				{loading ? (
					<p className="tasks-stats">正在加载定时任务…</p>
				) : jobs.length === 0 ? (
					<section className="tasks-empty">
						<h2>还没有定时任务</h2>
						<p>
							可以直接在对话中说，例如：「每周五下午 5 点帮我总结 AI 新闻和研报并汇报」，或「明早 9
							点提醒我带身份证」。
						</p>
					</section>
				) : (
					<ul className="tasks-list">
						{jobs.map((job) => {
							const isEditing = editingId === job.id && draft !== null;
							const isExpanded = expandedRunsId === job.id;
							const runs = runsByJob[job.id] ?? [];
							return (
								<li key={job.id} className="task-card" data-job-id={job.id}>
									<div className="task-card-top">
										<div className="task-title-row">
											<h2 className="task-title">{job.title}</h2>
											<span className="task-badge" data-tone={job.running ? "running" : job.status}>
												{job.running
													? "运行中"
													: job.status === "active"
														? "已启用"
														: job.status === "paused"
															? "已暂停"
															: "已完成"}
											</span>
											<span className="task-badge">
												{job.mode === "agent_run" ? "助理执行" : "直接提醒"}
											</span>
											{job.lastStatus === "failed" && (
												<span className="task-badge" data-tone="failed">
													上次失败
												</span>
											)}
										</div>
										<div className="task-actions">
											<button
												type="button"
												className="btn btn-subtle"
												data-action="run-now"
												disabled={busyId === job.id || job.running}
												onClick={() => void handleRunNow(job)}
											>
												{job.running ? "运行中…" : "立即试跑一次"}
											</button>
											{job.status !== "completed" && (
												<button
													type="button"
													className="btn btn-subtle"
													data-action="toggle-status"
													disabled={busyId === job.id}
													onClick={() => void toggleStatus(job)}
												>
													{job.status === "active" ? "暂停" : "恢复"}
												</button>
											)}
											<button
												type="button"
												className="btn btn-subtle"
												data-action="edit"
												disabled={busyId === job.id}
												onClick={() => (isEditing ? setEditingId(null) : startEdit(job))}
											>
												{isEditing ? "取消编辑" : "编辑"}
											</button>
											<button
												type="button"
												className="btn btn-subtle"
												data-action="runs"
												onClick={() => toggleRuns(job.id)}
											>
												{isExpanded ? "收起记录" : "执行记录"}
											</button>
											<button
												type="button"
												className="btn btn-subtle"
												data-action="delete"
												disabled={busyId === job.id}
												onClick={() => void handleDelete(job)}
											>
												删除
											</button>
										</div>
									</div>

									<div className="task-meta">
										<span>周期：{job.scheduleText}</span>
										<span>
											下次执行：{job.nextRunAt ? dateTimeFormat.format(new Date(job.nextRunAt)) : "无"}
										</span>
										{job.lastRunAt && (
											<span>
												上次执行：{dateTimeFormat.format(new Date(job.lastRunAt))}（
												{job.lastStatus === "succeeded"
													? "成功"
													: job.lastStatus === "failed"
														? "失败"
														: "已跳过"}
												）
											</span>
										)}
									</div>

									<p className="task-body-preview">
										{job.mode === "agent_run" ? job.prompt : job.reminderText}
									</p>

									{isEditing && draft && (
										<form
											className="task-edit-form"
											onSubmit={(event) => {
												event.preventDefault();
												void saveEdit(job);
											}}
										>
											<label className="task-field">
												任务名称
												<input
													type="text"
													value={draft.title}
													maxLength={60}
													required
													onChange={(event) => setDraft({ ...draft, title: event.target.value })}
												/>
											</label>

											<div className="task-schedule-row">
												<label className="task-field">
													周期类型
													<select
														value={draft.kind}
														onChange={(event) =>
															setDraft({ ...draft, kind: event.target.value as JobSchedule["kind"] })
														}
													>
														<option value="once">一次性</option>
														<option value="daily">每天</option>
														<option value="weekly">每周</option>
														<option value="monthly">每月</option>
													</select>
												</label>

												{draft.kind === "once" ? (
													<label className="task-field">
														触发时间
														<input
															type="datetime-local"
															value={draft.runAt}
															required
															onChange={(event) => setDraft({ ...draft, runAt: event.target.value })}
														/>
													</label>
												) : (
													<label className="task-field">
														时间
														<input
															type="time"
															value={draft.time}
															required
															onChange={(event) => setDraft({ ...draft, time: event.target.value })}
														/>
													</label>
												)}

												{draft.kind === "monthly" && (
													<label className="task-field">
														每月几号
														<input
															type="number"
															min={1}
															max={31}
															value={draft.dayOfMonth}
															required
															onChange={(event) =>
																setDraft({ ...draft, dayOfMonth: Number(event.target.value) || 1 })
															}
														/>
													</label>
												)}
											</div>

											{draft.kind === "weekly" && (
												<fieldset className="task-weekdays" aria-label="选择周几">
													{weekdayOptions.map((item) => {
														const selected = draft.weekdays.includes(item.value);
														return (
															<button
																key={item.value}
																type="button"
																className="task-weekday-btn"
																data-selected={selected ? "true" : undefined}
																onClick={() => {
																	const next = selected
																		? draft.weekdays.filter((d) => d !== item.value)
																		: [...draft.weekdays, item.value].sort((a, b) => a - b);
																	if (next.length > 0) setDraft({ ...draft, weekdays: next });
																}}
															>
																{item.label}
															</button>
														);
													})}
												</fieldset>
											)}

											<label className="task-field">
												{job.mode === "agent_run" ? "后台任务说明" : "提醒文案"}
												<textarea
													value={draft.body}
													required
													onChange={(event) => setDraft({ ...draft, body: event.target.value })}
												/>
											</label>

											<div className="task-actions">
												<button type="submit" className="btn btn-primary" disabled={busyId === job.id}>
													保存修改
												</button>
												<button
													type="button"
													className="btn btn-subtle"
													onClick={() => {
														setEditingId(null);
														setDraft(null);
													}}
												>
													取消
												</button>
											</div>
										</form>
									)}

									{isExpanded && (
										<div className="task-runs">
											{runs.length === 0 ? (
												<span className="tasks-stats">暂无执行记录。</span>
											) : (
												<ul className="task-runs-list">
													{runs.map((run) => (
														<li key={run.id} className="task-run-row">
															<span>{dateTimeFormat.format(new Date(run.startedAt))}</span>
															<span>
																{run.trigger === "manual"
																	? "手动试跑"
																	: run.trigger === "catch_up"
																		? "停机补跑"
																		: "定时触发"}
															</span>
															<span>
																{run.status === "succeeded"
																	? "成功"
																	: run.status === "failed"
																		? `失败（尝试 ${run.attempts} 次）`
																		: run.status === "skipped"
																			? "已跳过"
																			: "运行中"}
															</span>
															{run.durationMs !== null && (
																<span>{(run.durationMs / 1000).toFixed(1)}s</span>
															)}
															{run.errorSummary && (
																<span className="task-run-error">{run.errorSummary}</span>
															)}
														</li>
													))}
												</ul>
											)}
										</div>
									)}
								</li>
							);
						})}
					</ul>
				)}
			</main>
		</div>
	);
}
