import { type FormEvent, useCallback, useEffect, useState } from "react";
import { Modal } from "../shared/Modal.tsx";
import { apiRequest } from "../shared/session.ts";
import { Topbar } from "../shared/Topbar.tsx";

type RunRule = "all" | "outdoor" | "treadmill";
type Activity = "run" | "outdoor" | "treadmill" | "strength";

type GoalMaterial = { id: number; text: string };
type Goal = {
	id: string;
	title: string;
	area: string | null;
	state: "active" | "ended";
	materials: GoalMaterial[];
	trackerIds: string[];
	recordIds: string[];
};
type Tracker = {
	id: string;
	name: string;
	rule: RunRule;
	revision: number;
	legacyScope: 0 | 1;
	paused: boolean;
	pausedDays: string[];
	count: number | null;
};
type Workout = {
	id: string;
	day: string;
	time: string | null;
	activity: Activity;
	notes: string;
	revision: number;
};
type GoalsSnapshot = {
	timeZone: string;
	start: string;
	end: string;
	currentWeek: string;
	goals: Goal[];
	trackers: Tracker[];
	workouts: Workout[];
};

const ruleLabels: Record<RunRule, string> = {
	all: "所有跑步",
	outdoor: "只算户外跑",
	treadmill: "只算跑步机",
};

const activityLabels: Record<Activity, string> = {
	run: "跑步",
	outdoor: "户外跑",
	treadmill: "跑步机",
	strength: "力量训练",
};

function shiftDay(day: string, amount: number): string {
	const date = new Date(day);
	date.setUTCDate(date.getUTCDate() + amount);
	return date.toISOString().slice(0, 10);
}

export function GoalsApp() {
	const [snapshot, setSnapshot] = useState<GoalsSnapshot | undefined>();
	const [selectedId, setSelectedId] = useState<string | undefined>();
	const [week, setWeek] = useState<string | undefined>();
	const [busy, setBusy] = useState(false);
	const [status, setStatus] = useState<{ text: string; error: boolean }>({
		text: "正在读取目标与追踪。",
		error: false,
	});
	const [showRetry, setShowRetry] = useState(false);

	// Dialog states
	const [newGoalOpen, setNewGoalOpen] = useState(false);
	const [goalTitle, setGoalTitle] = useState("");
	const [goalArea, setGoalArea] = useState("");

	const [newTrackerOpen, setNewTrackerOpen] = useState(false);
	const [trackerName, setTrackerName] = useState("每周跑步次数");
	const [trackerRule, setTrackerRule] = useState<RunRule | "">("");

	const [editingTracker, setEditingTracker] = useState<Tracker | undefined>();
	const [editingRule, setEditingRule] = useState<RunRule>("all");

	const [newMaterialOpen, setNewMaterialOpen] = useState(false);
	const [materialText, setMaterialText] = useState("");
	const [deletingMaterial, setDeletingMaterial] = useState<{ goalId: string; item: GoalMaterial } | undefined>();

	const [editingWorkout, setEditingWorkout] = useState<Workout | undefined>();
	const [workoutDay, setWorkoutDay] = useState("");
	const [workoutTime, setWorkoutTime] = useState("");
	const [workoutActivity, setWorkoutActivity] = useState<Activity>("run");
	const [workoutNotes, setWorkoutNotes] = useState("");
	const [deletingWorkout, setDeletingWorkout] = useState<Workout | undefined>();

	const [linkTrackerId, setLinkTrackerId] = useState("");

	const fetchSnapshot = useCallback(async (requestedWeek?: string) => {
		const path = requestedWeek ? `/api/goals?week=${encodeURIComponent(requestedWeek)}` : "/api/goals";
		const response = await apiRequest<GoalsSnapshot & { error?: string }>(path);
		if (!response.ok) throw new Error(response.data.error ?? "读取目标失败，请重试。");
		const data = response.data;
		setSnapshot(data);
		setWeek(data.start === data.currentWeek ? undefined : data.start);
		setSelectedId((prev) => (prev && data.goals.some(({ id }) => id === prev) ? prev : data.goals[0]?.id));
		setShowRetry(false);
		return data;
	}, []);

	const load = useCallback(
		async (requestedWeek?: string) => {
			setBusy(true);
			try {
				await fetchSnapshot(requestedWeek);
				setStatus({ text: "", error: false });
			} catch (error) {
				setStatus({ text: error instanceof Error ? error.message : "读取失败。", error: true });
				setShowRetry(true);
			} finally {
				setBusy(false);
			}
		},
		[fetchSnapshot],
	);

	useEffect(() => {
		void load();
		const onPageShow = (event: PageTransitionEvent) => {
			if (event.persisted) void load();
		};
		window.addEventListener("pageshow", onPageShow);
		return () => window.removeEventListener("pageshow", onPageShow);
	}, [load]);

	async function mutate<T>(path: string, body: object, onSaved: (data: T) => string, targetWeek = week) {
		if (busy) return;
		setBusy(true);
		let savedText = "";
		try {
			const response = await apiRequest<T & { error?: string }>(path, body);
			if (!response.ok) throw new Error(response.data.error ?? "目标操作失败，请重试。");
			savedText = onSaved(response.data);
			await fetchSnapshot(targetWeek);
			setStatus({ text: savedText, error: false });
		} catch (error) {
			setStatus({
				text: savedText
					? `${savedText}未能刷新页面，请重新读取。`
					: error instanceof Error
						? error.message
						: "操作失败，请重试。",
				error: true,
			});
			setShowRetry(true);
		} finally {
			setBusy(false);
		}
	}

	async function handleCreateGoal(event: FormEvent) {
		event.preventDefault();
		await mutate<{ id: string }>("/api/goals", { title: goalTitle, area: goalArea.trim() || undefined }, ({ id }) => {
			setSelectedId(id);
			setGoalTitle("");
			setGoalArea("");
			setNewGoalOpen(false);
			return "目标已保存。";
		});
	}

	async function handleCreateTracker(event: FormEvent) {
		event.preventDefault();
		if (!trackerRule) return;
		await mutate("/api/goals/trackers", { name: trackerName, rule: trackerRule }, () => {
			setTrackerName("每周跑步次数");
			setTrackerRule("");
			setNewTrackerOpen(false);
			return "追踪项已新增。";
		});
	}

	async function handleEditTrackerRule(event: FormEvent) {
		event.preventDefault();
		if (!editingTracker) return;
		await mutate(
			`/api/goals/trackers/${editingTracker.id}/rule`,
			{ rule: editingRule, revision: editingTracker.revision },
			() => {
				setEditingTracker(undefined);
				return "统计口径已保存，历史已重算。";
			},
		);
	}

	async function handleAddMaterial(event: FormEvent) {
		event.preventDefault();
		if (!selectedGoal) return;
		await mutate(`/api/goals/${selectedGoal.id}/materials`, { text: materialText }, () => {
			setMaterialText("");
			setNewMaterialOpen(false);
			return "参考资料已保存。";
		});
	}

	async function handleDeleteMaterial() {
		if (!deletingMaterial) return;
		const { goalId, item } = deletingMaterial;
		await mutate(`/api/goals/${goalId}/materials/delete`, { id: item.id }, () => {
			setDeletingMaterial(undefined);
			return "参考资料已删除。";
		});
	}

	async function handleEditWorkout(event: FormEvent) {
		event.preventDefault();
		if (!editingWorkout) return;
		await mutate(
			`/api/goals/workouts/${editingWorkout.id}/edit`,
			{
				day: workoutDay,
				time: workoutTime.trim() || null,
				activity: workoutActivity,
				notes: workoutNotes,
				revision: editingWorkout.revision,
			},
			() => {
				setEditingWorkout(undefined);
				return "训练记录已更新。";
			},
		);
	}

	async function handleDeleteWorkout() {
		if (!deletingWorkout) return;
		const target = deletingWorkout;
		await mutate(`/api/goals/workouts/${target.id}/delete`, {}, () => {
			setDeletingWorkout(undefined);
			return "训练记录已删除。";
		});
	}

	async function handleLinkReference(
		goalId: string,
		kind: "tracker" | "record",
		id: string,
		action: "link" | "unlink",
	) {
		await mutate(`/api/goals/${goalId}/references`, { kind, id, action }, () => {
			if (kind === "tracker" && action === "link") setLinkTrackerId("");
			return action === "link" ? "已关联到目标。" : "已解除关联，原内容保留。";
		});
	}

	const activeGoals = snapshot?.goals.filter(({ state }) => state === "active") ?? [];
	const endedGoals = snapshot?.goals.filter(({ state }) => state === "ended") ?? [];
	const selectedGoal = snapshot?.goals.find(({ id }) => id === selectedId);
	const isCurrentWeek = !snapshot || snapshot.start >= snapshot.currentWeek;

	const linkedTrackers =
		snapshot && selectedGoal ? snapshot.trackers.filter(({ id }) => selectedGoal.trackerIds.includes(id)) : [];
	const unlinkedTrackers =
		snapshot && selectedGoal ? snapshot.trackers.filter(({ id }) => !selectedGoal.trackerIds.includes(id)) : [];

	return (
		<div className="app-shell">
			<Topbar current="goals" />
			<main className="page-main" aria-labelledby="goals-title">
				<div className="page-header">
					<h1 id="goals-title" className="page-title">
						目标与追踪
					</h1>
					<button
						type="button"
						id="open-new-goal"
						className="btn btn-primary"
						disabled={busy || !snapshot}
						onClick={() => setNewGoalOpen(true)}
					>
						新建目标
					</button>
				</div>

				{(status.text || showRetry) && (
					<div className="status-bar" data-error={status.error ? "true" : undefined}>
						<output id="goal-status" className="status-text">
							{status.text}
						</output>
						{showRetry && (
							<button
								id="retry-goals"
								type="button"
								className="btn btn-subtle"
								disabled={busy}
								onClick={() => void load(week)}
							>
								重新读取
							</button>
						)}
					</div>
				)}

				{snapshot && (
					<>
						<section className="goals-grid" aria-labelledby="goal-list-title">
							<div className="card">
								<div className="card-header">
									<h2 id="goal-list-title" className="card-title">
										目标
										<span className="badge">{activeGoals.length}</span>
									</h2>
								</div>

								{snapshot.goals.length === 0 ? (
									<p id="goals-empty" className="muted">
										暂无目标。可先新建目标，或直接管理下方的独立追踪项与训练记录。
									</p>
								) : (
									<>
										{activeGoals.length === 0 ? (
											<p className="muted">暂无进行中的目标。</p>
										) : (
											<ul id="active-goals" className="goal-list-items">
												{activeGoals.map((goal) => (
													<li key={goal.id}>
														<button
															type="button"
															className="goal-item-btn"
															aria-pressed={goal.id === selectedId}
															disabled={busy}
															onClick={() => {
																setSelectedId(goal.id);
																setLinkTrackerId("");
															}}
														>
															<span className="goal-item-top">
																<span className="goal-item-title">{goal.title}</span>
																{goal.area && <span className="badge badge-muted">{goal.area}</span>}
															</span>
															<span className="goal-item-meta">
																<span>追踪 {goal.trackerIds.length}</span>
																<span>·</span>
																<span>资料 {goal.materials.length}</span>
															</span>
														</button>
													</li>
												))}
											</ul>
										)}

										{endedGoals.length > 0 && (
											<details className="ended-details" open={selectedGoal?.state === "ended"}>
												<summary>
													已结束目标
													<span className="badge badge-muted">{endedGoals.length}</span>
												</summary>
												<ul id="ended-goals" className="goal-list-items">
													{endedGoals.map((goal) => (
														<li key={goal.id}>
															<button
																type="button"
																className="goal-item-btn"
																aria-pressed={goal.id === selectedId}
																disabled={busy}
																onClick={() => {
																	setSelectedId(goal.id);
																	setLinkTrackerId("");
																}}
															>
																<span className="goal-item-top">
																	<span className="goal-item-title">{goal.title}</span>
																	<span className="badge badge-muted">已结束</span>
																</span>
																{goal.area && <span className="goal-item-meta">{goal.area}</span>}
															</button>
														</li>
													))}
												</ul>
											</details>
										)}
									</>
								)}
							</div>

							<div id="goal-detail" className="card">
								{!selectedGoal ? (
									<p className="muted">选择左侧目标查看详情、关联追踪与参考资料。</p>
								) : (
									<div className="goal-detail-sections">
										<div className="card-header" style={{ marginBottom: 0 }}>
											<div>
												<h3 id="goal-name" className="card-title">
													{selectedGoal.title}
												</h3>
												<p id="goal-state" className="muted" style={{ margin: "4px 0 0" }}>
													{[selectedGoal.state === "active" ? "进行中" : "已结束", selectedGoal.area]
														.filter(Boolean)
														.join(" · ")}
												</p>
											</div>
											<button
												id="change-goal-state"
												type="button"
												className="btn btn-subtle"
												disabled={busy}
												onClick={() => {
													const ending = selectedGoal.state === "active";
													void mutate(
														`/api/goals/${selectedGoal.id}/state`,
														{ state: ending ? "ended" : "active" },
														() => (ending ? "目标已结束，追踪状态未变。" : "目标已恢复。"),
													);
												}}
											>
												{selectedGoal.state === "active" ? "结束目标" : "恢复目标"}
											</button>
										</div>

										<div className="detail-block" id="goal-references">
											<div className="detail-block-header">
												<h4 className="detail-block-title">
													关联的追踪项
													<span className="badge">{linkedTrackers.length}</span>
												</h4>
											</div>
											{linkedTrackers.length === 0 ? (
												<p className="muted" style={{ margin: 0 }}>
													暂无关联追踪项
												</p>
											) : (
												<ul className="row-list">
													{linkedTrackers.map((tracker) => (
														<li key={tracker.id}>
															<div className="row-content">
																<span className="row-note">{tracker.name}</span>
																<span className="muted">
																	{ruleLabels[tracker.rule]}
																	{tracker.count === null
																		? " · 暂停期间"
																		: ` · 所选周已记录 ${tracker.count} 次`}
																</span>
															</div>
															<button
																type="button"
																className="btn btn-ghost"
																aria-label={`解除关联：${tracker.name}`}
																disabled={busy}
																onClick={() =>
																	void handleLinkReference(
																		selectedGoal.id,
																		"tracker",
																		tracker.id,
																		"unlink",
																	)
																}
															>
																解除关联
															</button>
														</li>
													))}
												</ul>
											)}
											{unlinkedTrackers.length > 0 && (
												<form
													className="inline-link-form"
													onSubmit={(event) => {
														event.preventDefault();
														if (linkTrackerId) {
															void handleLinkReference(
																selectedGoal.id,
																"tracker",
																linkTrackerId,
																"link",
															);
														}
													}}
												>
													<select
														id="reference-tracker-picker"
														aria-label="选择要关联的追踪项"
														value={linkTrackerId}
														disabled={busy}
														required
														onChange={(event) => setLinkTrackerId(event.target.value)}
													>
														<option value="" disabled>
															选择要关联的追踪项
														</option>
														{unlinkedTrackers.map((tracker) => (
															<option key={tracker.id} value={tracker.id}>
																{tracker.name}
															</option>
														))}
													</select>
													<button
														type="submit"
														className="btn btn-subtle"
														disabled={busy || !linkTrackerId}
													>
														关联到目标
													</button>
												</form>
											)}
										</div>

										<div className="detail-block" id="goal-materials">
											<div className="detail-block-header">
												<h4 className="detail-block-title">
													参考资料
													<span className="badge">{selectedGoal.materials.length}</span>
												</h4>
												<button
													id="open-new-material"
													type="button"
													className="btn btn-subtle"
													disabled={busy}
													onClick={() => setNewMaterialOpen(true)}
												>
													添加资料
												</button>
											</div>
											{selectedGoal.materials.length === 0 ? (
												<p id="materials-empty" className="muted" style={{ margin: 0 }}>
													暂无参考资料
												</p>
											) : (
												<ul id="materials" className="row-list">
													{selectedGoal.materials.map((item) => (
														<li key={item.id}>
															<p className="row-content row-note">{item.text}</p>
															<button
																type="button"
																className="btn btn-danger"
																aria-label={`删除资料：${item.text.slice(0, 40)}`}
																disabled={busy}
																onClick={() => setDeletingMaterial({ goalId: selectedGoal.id, item })}
															>
																删除
															</button>
														</li>
													))}
												</ul>
											)}
										</div>
									</div>
								)}
							</div>
						</section>

						<section id="exercise" className="card" aria-labelledby="tracker-title">
							<div className="card-header">
								<h2 id="tracker-title" className="card-title">
									独立追踪
									<span className="badge">{snapshot.trackers.length}</span>
								</h2>
								<button
									id="open-new-tracker"
									type="button"
									className="btn btn-subtle"
									disabled={busy}
									onClick={() => setNewTrackerOpen(true)}
								>
									新增追踪项
								</button>
							</div>

							<div className="week-bar" id="goal-week">
								<div>
									<p id="week-range" className="week-range">
										{snapshot.start} 至 {snapshot.end}
									</p>
									<p id="week-zone" className="muted" style={{ margin: 0 }}>
										{snapshot.timeZone} · 周一至周日
									</p>
								</div>
								<fieldset className="week-actions" aria-label="选择周">
									<button
										type="button"
										id="prev-week"
										className="btn"
										disabled={busy}
										onClick={() => void load(shiftDay(snapshot.start, -7))}
									>
										上一周
									</button>
									{!isCurrentWeek && (
										<button
											type="button"
											id="current-week"
											className="btn btn-subtle"
											disabled={busy}
											onClick={() => void load(undefined)}
										>
											回到本周
										</button>
									)}
									<button
										type="button"
										id="next-week"
										className="btn"
										disabled={busy || isCurrentWeek}
										onClick={() => void load(shiftDay(snapshot.start, 7))}
									>
										下一周
									</button>
								</fieldset>
							</div>

							{snapshot.trackers.length === 0 ? (
								<p id="trackers-empty" className="muted" style={{ margin: 0 }}>
									暂无追踪项
								</p>
							) : (
								<ul id="trackers" className="tracker-grid">
									{snapshot.trackers.map((tracker) => (
										<li key={tracker.id} className="tracker-card">
											<div className="tracker-card-top">
												<h3 className="tracker-name">{tracker.name}</h3>
												<span className="goal-count">
													{tracker.count === null ? "暂停期间" : `已记录 ${tracker.count} 次`}
												</span>
											</div>
											<p className="muted" style={{ margin: 0 }}>
												{ruleLabels[tracker.rule]}
												{tracker.paused ? " · 当前已暂停" : ""}
											</p>
											{tracker.legacyScope === 1 && (
												<p className="muted" style={{ margin: 0 }}>
													旧版历史范围 · 不含迁移前未归到运动的训练
												</p>
											)}
											{tracker.pausedDays.length > 0 && tracker.count !== null && (
												<p className="muted" style={{ margin: 0 }}>
													暂停日期：{tracker.pausedDays.join("、")}
												</p>
											)}
											<div className="tracker-actions">
												<button
													type="button"
													className="btn"
													disabled={busy}
													aria-label={`${tracker.paused ? "恢复" : "暂停"}「${tracker.name}」`}
													onClick={() =>
														void mutate(
															`/api/goals/trackers/${tracker.id}/state`,
															{ state: tracker.paused ? "active" : "paused" },
															() => (tracker.paused ? "追踪项已恢复。" : "追踪项已暂停。"),
														)
													}
												>
													{tracker.paused ? "恢复" : "暂停"}
												</button>
												<button
													type="button"
													className="btn btn-subtle"
													disabled={busy}
													aria-label={`修改「${tracker.name}」的统计口径`}
													onClick={() => {
														setEditingTracker(tracker);
														setEditingRule(tracker.rule);
													}}
												>
													修改口径
												</button>
											</div>
										</li>
									))}
								</ul>
							)}
						</section>

						<section id="workout-section" className="card" aria-labelledby="workout-title">
							<div className="card-header">
								<h2 id="workout-title" className="card-title">
									训练记录（所选周）
									<span className="badge">{snapshot.workouts.length}</span>
								</h2>
								{selectedGoal && (
									<span className="muted">
										当前目标「{selectedGoal.title}」已关联 {selectedGoal.recordIds.length} 条
									</span>
								)}
							</div>

							{snapshot.workouts.length === 0 ? (
								<p id="workouts-empty" className="muted" style={{ margin: 0 }}>
									所选周暂无训练记录
								</p>
							) : (
								<ul id="workouts" className="row-list">
									{snapshot.workouts.map((workout) => {
										const linked = selectedGoal?.recordIds.includes(workout.id) ?? false;
										return (
											<li key={workout.id}>
												<div className="row-content">
													<div className="workout-meta">
														<span className="badge">{activityLabels[workout.activity]}</span>
														<time
															className="muted"
															dateTime={workout.time ? `${workout.day}T${workout.time}` : workout.day}
														>
															{workout.time ? `${workout.day} ${workout.time}` : workout.day}
														</time>
														{linked && <span className="badge badge-muted">已关联当前目标</span>}
													</div>
													{workout.notes && <p className="row-note">{workout.notes}</p>}
												</div>
												<div className="workout-actions">
													{selectedGoal && (
														<button
															type="button"
															className={linked ? "btn btn-ghost" : "btn btn-subtle"}
															disabled={busy}
															onClick={() =>
																void handleLinkReference(
																	selectedGoal.id,
																	"record",
																	workout.id,
																	linked ? "unlink" : "link",
																)
															}
														>
															{linked ? "解除关联" : "关联到目标"}
														</button>
													)}
													<button
														type="button"
														className="btn btn-ghost"
														disabled={busy}
														aria-label={`编辑训练记录：${workout.day} ${activityLabels[workout.activity]}`}
														onClick={() => {
															setEditingWorkout(workout);
															setWorkoutDay(workout.day);
															setWorkoutTime(workout.time ?? "");
															setWorkoutActivity(workout.activity);
															setWorkoutNotes(workout.notes);
														}}
													>
														编辑
													</button>
													<button
														type="button"
														className="btn btn-danger"
														disabled={busy}
														aria-label={`删除训练记录：${workout.day} ${activityLabels[workout.activity]}`}
														onClick={() => setDeletingWorkout(workout)}
													>
														删除
													</button>
												</div>
											</li>
										);
									})}
								</ul>
							)}
						</section>
					</>
				)}
			</main>

			<Modal
				id="new-goal-dialog"
				open={newGoalOpen}
				title="新建目标"
				titleId="new-goal-title"
				onClose={() => setNewGoalOpen(false)}
			>
				<form id="goal-form" className="modal-body" onSubmit={(event) => void handleCreateGoal(event)}>
					<div className="field">
						<label htmlFor="goal-title">想达成什么</label>
						<input
							id="goal-title"
							maxLength={60}
							placeholder="例如：备战半马"
							value={goalTitle}
							required
							onChange={(event) => setGoalTitle(event.target.value)}
						/>
					</div>
					<div className="field">
						<label htmlFor="goal-area">领域（选填）</label>
						<input
							id="goal-area"
							maxLength={60}
							placeholder="例如：运动"
							value={goalArea}
							onChange={(event) => setGoalArea(event.target.value)}
						/>
					</div>
					<div className="modal-actions">
						<button type="button" className="btn" onClick={() => setNewGoalOpen(false)}>
							取消
						</button>
						<button type="submit" className="btn btn-primary" disabled={busy}>
							创建目标
						</button>
					</div>
				</form>
			</Modal>

			<Modal
				id="new-tracker-dialog"
				open={newTrackerOpen}
				title="新增追踪项"
				titleId="new-tracker-title"
				onClose={() => setNewTrackerOpen(false)}
			>
				<form id="tracker-form" className="modal-body" onSubmit={(event) => void handleCreateTracker(event)}>
					<div className="field">
						<label htmlFor="tracker-name">追踪项名称</label>
						<input
							id="tracker-name"
							maxLength={60}
							value={trackerName}
							required
							onChange={(event) => setTrackerName(event.target.value)}
						/>
					</div>
					<div className="field">
						<label htmlFor="tracker-rule">每周跑步次数 · 统计口径</label>
						<select
							id="tracker-rule"
							value={trackerRule}
							required
							onChange={(event) => setTrackerRule(event.target.value as RunRule)}
						>
							<option value="" disabled>
								选择统计口径
							</option>
							{(Object.entries(ruleLabels) as [RunRule, string][]).map(([rule, label]) => (
								<option key={rule} value={rule}>
									{label}
								</option>
							))}
						</select>
					</div>
					<div className="modal-actions">
						<button type="button" className="btn" onClick={() => setNewTrackerOpen(false)}>
							取消
						</button>
						<button type="submit" className="btn btn-primary" disabled={busy || !trackerRule}>
							新增追踪项
						</button>
					</div>
				</form>
			</Modal>

			<Modal
				id="edit-tracker-dialog"
				open={Boolean(editingTracker)}
				title={editingTracker ? `修改「${editingTracker.name}」的统计口径` : "修改统计口径"}
				titleId="edit-tracker-title"
				onClose={() => setEditingTracker(undefined)}
			>
				<form id="edit-tracker-form" className="modal-body" onSubmit={(event) => void handleEditTrackerRule(event)}>
					<div className="field">
						<label htmlFor="edit-tracker-rule">统计口径</label>
						<select
							id="edit-tracker-rule"
							value={editingRule}
							onChange={(event) => setEditingRule(event.target.value as RunRule)}
						>
							{(Object.entries(ruleLabels) as [RunRule, string][]).map(([rule, label]) => (
								<option key={rule} value={rule}>
									{label}
								</option>
							))}
						</select>
					</div>
					<div className="modal-actions">
						<button type="button" className="btn" onClick={() => setEditingTracker(undefined)}>
							取消
						</button>
						<button type="submit" className="btn btn-primary" disabled={busy}>
							保存并重算
						</button>
					</div>
				</form>
			</Modal>

			<Modal
				id="new-material-dialog"
				open={newMaterialOpen}
				title="添加参考资料"
				titleId="new-material-title"
				onClose={() => setNewMaterialOpen(false)}
			>
				<form id="material-form" className="modal-body" onSubmit={(event) => void handleAddMaterial(event)}>
					<div className="field">
						<label htmlFor="material-text">资料内容</label>
						<textarea
							id="material-text"
							rows={5}
							maxLength={4000}
							placeholder="例如：12 周半马训练计划、配速表或注意事项"
							value={materialText}
							required
							onChange={(event) => setMaterialText(event.target.value)}
						/>
					</div>
					<div className="modal-actions">
						<button type="button" className="btn" onClick={() => setNewMaterialOpen(false)}>
							取消
						</button>
						<button type="submit" className="btn btn-primary" disabled={busy}>
							保存资料
						</button>
					</div>
				</form>
			</Modal>

			<Modal
				id="delete-material-dialog"
				open={Boolean(deletingMaterial)}
				title="删除这条参考资料？"
				titleId="delete-material-title"
				descriptionId="delete-material-desc"
				onClose={() => setDeletingMaterial(undefined)}
			>
				<p id="delete-material-desc" className="muted" style={{ margin: 0 }}>
					仅删除这条参考资料，不影响目标状态、追踪项或训练记录。
				</p>
				{deletingMaterial && <p className="confirm-preview">{deletingMaterial.item.text}</p>}
				<div className="modal-actions">
					<button type="button" className="btn" onClick={() => setDeletingMaterial(undefined)}>
						取消
					</button>
					<button
						id="confirm-delete-material"
						type="button"
						className="btn btn-danger-solid"
						disabled={busy}
						onClick={() => void handleDeleteMaterial()}
					>
						确认删除
					</button>
				</div>
			</Modal>

			<Modal
				id="edit-workout-dialog"
				open={Boolean(editingWorkout)}
				title="编辑训练记录"
				titleId="edit-workout-title"
				onClose={() => setEditingWorkout(undefined)}
			>
				<form id="edit-workout-form" className="modal-body" onSubmit={(event) => void handleEditWorkout(event)}>
					<div className="field">
						<label htmlFor="edit-workout-day">日期</label>
						<input
							id="edit-workout-day"
							type="date"
							value={workoutDay}
							required
							onChange={(event) => setWorkoutDay(event.target.value)}
						/>
					</div>
					<div className="field">
						<label htmlFor="edit-workout-time">开始时间（选填，如 19:00）</label>
						<input
							id="edit-workout-time"
							type="time"
							value={workoutTime}
							onChange={(event) => setWorkoutTime(event.target.value)}
						/>
					</div>
					<div className="field">
						<label htmlFor="edit-workout-activity">训练类型</label>
						<select
							id="edit-workout-activity"
							value={workoutActivity}
							onChange={(event) => setWorkoutActivity(event.target.value as Activity)}
						>
							{(Object.entries(activityLabels) as [Activity, string][]).map(([value, label]) => (
								<option key={value} value={value}>
									{label}
								</option>
							))}
						</select>
					</div>
					<div className="field">
						<label htmlFor="edit-workout-notes">详情备注（选填）</label>
						<textarea
							id="edit-workout-notes"
							rows={3}
							maxLength={1000}
							value={workoutNotes}
							onChange={(event) => setWorkoutNotes(event.target.value)}
						/>
					</div>
					<div className="modal-actions">
						<button type="button" className="btn" onClick={() => setEditingWorkout(undefined)}>
							取消
						</button>
						<button type="submit" id="save-workout-edit" className="btn btn-primary" disabled={busy}>
							保存修改
						</button>
					</div>
				</form>
			</Modal>

			<Modal
				id="delete-workout-dialog"
				open={Boolean(deletingWorkout)}
				title="删除这条训练记录？"
				titleId="delete-workout-title"
				descriptionId="delete-workout-desc"
				onClose={() => setDeletingWorkout(undefined)}
			>
				<p id="delete-workout-desc" className="muted" style={{ margin: 0 }}>
					删除后会同步更新相关追踪项统计，且不可恢复。
				</p>
				{deletingWorkout && (
					<p className="confirm-preview">
						{[
							activityLabels[deletingWorkout.activity],
							deletingWorkout.time ? `${deletingWorkout.day} ${deletingWorkout.time}` : deletingWorkout.day,
							deletingWorkout.notes,
						]
							.filter(Boolean)
							.join(" · ")}
					</p>
				)}
				<div className="modal-actions">
					<button type="button" className="btn" onClick={() => setDeletingWorkout(undefined)}>
						取消
					</button>
					<button
						id="confirm-delete-workout"
						type="button"
						className="btn btn-danger-solid"
						disabled={busy}
						onClick={() => void handleDeleteWorkout()}
					>
						确认删除
					</button>
				</div>
			</Modal>
		</div>
	);
}
