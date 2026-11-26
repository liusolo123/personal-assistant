import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { Modal } from "../shared/Modal.tsx";
import { apiRequest } from "../shared/session.ts";
import { EntryRow, GoalDetail, NotFound, TrackerDetail } from "./GoalViews.tsx";
import {
	activityLabels,
	type BuiltinActivity,
	categoryLabel,
	formatTrackerRule,
	formatTrackerSchedule,
	formatTrackerSummary,
	formatWeekRange,
	type GoalMaterial,
	type GoalsSnapshot,
	type RunRule,
	type Workout,
} from "./types.ts";

type Route = { kind: "overview" } | { kind: "goal"; id: string } | { kind: "tracker"; id: string };

function readRoute(): Route {
	const path = window.location.hash.slice(1) || "/";
	const goalMatch = /^\/goals\/([^/]+)$/.exec(path);
	if (goalMatch) return { kind: "goal", id: goalMatch[1] };
	const trackerMatch = /^\/trackers\/([^/]+)$/.exec(path);
	if (trackerMatch) return { kind: "tracker", id: trackerMatch[1] };
	return { kind: "overview" };
}

export function GoalsApp() {
	const mainRef = useRef<HTMLElement>(null);
	const [snapshot, setSnapshot] = useState<GoalsSnapshot | undefined>();
	const [route, setRoute] = useState<Route>(readRoute);
	const [filter, setFilter] = useState<"all" | "goals" | "trackers">("all");
	const [week, setWeek] = useState<string | undefined>();
	const [busy, setBusy] = useState(false);
	const [status, setStatus] = useState<{ text: string; error: boolean }>({
		text: "正在读取目标与追踪。",
		error: false,
	});
	const [showRetry, setShowRetry] = useState(false);
	const [deletingMaterial, setDeletingMaterial] = useState<{ goalId: string; item: GoalMaterial } | undefined>();
	const [editingWorkout, setEditingWorkout] = useState<Workout | undefined>();
	const [workoutDay, setWorkoutDay] = useState("");
	const [workoutTime, setWorkoutTime] = useState("");
	const [workoutActivity, setWorkoutActivity] = useState<BuiltinActivity>("run");
	const [workoutNotes, setWorkoutNotes] = useState("");
	const [deletingWorkout, setDeletingWorkout] = useState<Workout | undefined>();

	const fetchSnapshot = useCallback(async (requestedWeek?: string) => {
		const path = requestedWeek ? `/api/goals?week=${encodeURIComponent(requestedWeek)}` : "/api/goals";
		const response = await apiRequest<GoalsSnapshot & { error?: string }>(path);
		if (!response.ok) throw new Error(response.data.error ?? "读取目标失败，请重试。");
		const data = response.data;
		setSnapshot(data);
		setWeek(data.start === data.currentWeek ? undefined : data.start);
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

	useEffect(() => {
		const onHashChange = () => {
			setRoute(readRoute());
			mainRef.current?.closest(".page-scroll")?.scrollTo(0, 0);
		};
		window.addEventListener("hashchange", onHashChange);
		return () => window.removeEventListener("hashchange", onHashChange);
	}, []);

	function navigate(path: string) {
		window.location.hash = path;
	}

	async function mutate<T>(path: string, body: object, onSaved: (data: T) => string, targetWeek = week) {
		if (busy) return false;
		setBusy(true);
		let savedText = "";
		try {
			const response = await apiRequest<T & { error?: string }>(path, body);
			if (!response.ok) throw new Error(response.data.error ?? "目标操作失败，请重试。");
			savedText = onSaved(response.data);
			await fetchSnapshot(targetWeek);
			setStatus({ text: savedText, error: false });
			return true;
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
			return false;
		} finally {
			setBusy(false);
		}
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

	function handleLinkReference(goalId: string, kind: "tracker" | "record", id: string, action: "link" | "unlink") {
		return mutate(`/api/goals/${goalId}/references`, { kind, id, action }, () =>
			action === "link" ? "已关联到目标。" : "已解除关联，原内容保留。",
		);
	}

	function editWorkout(workout: Workout) {
		setEditingWorkout(workout);
		setWorkoutDay(workout.day);
		setWorkoutTime(workout.time ?? "");
		setWorkoutActivity(
			Object.hasOwn(activityLabels, workout.activity) ? (workout.activity as BuiltinActivity) : "run",
		);
		setWorkoutNotes(workout.notes);
	}

	const activeGoals = snapshot?.goals.filter(({ state }) => state === "active") ?? [];
	const endedGoals = snapshot?.goals.filter(({ state }) => state === "ended") ?? [];
	const selectedGoal = route.kind === "goal" ? snapshot?.goals.find(({ id }) => id === route.id) : undefined;
	const selectedTracker = route.kind === "tracker" ? snapshot?.trackers.find(({ id }) => id === route.id) : undefined;

	return (
		<div className="goals-shell">
			<main ref={mainRef} className="page-main goals-page" aria-label="目标与追踪" aria-busy={busy}>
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

				{snapshot && route.kind === "overview" && (
					<>
						<header className="collection-header">
							<p>
								{activeGoals.length} 个进行中的目标 · {snapshot.trackers.length} 个追踪项
							</p>
						</header>

						<fieldset className="collection-filters" aria-label="筛选条目类型">
							<button
								type="button"
								id="filter-all"
								aria-pressed={filter === "all"}
								onClick={() => setFilter("all")}
							>
								全部
							</button>
							<button
								type="button"
								id="filter-goals"
								aria-pressed={filter === "goals"}
								onClick={() => setFilter("goals")}
							>
								目标
							</button>
							<button
								type="button"
								id="filter-trackers"
								aria-pressed={filter === "trackers"}
								onClick={() => setFilter("trackers")}
							>
								追踪项
							</button>
						</fieldset>

						{filter !== "trackers" && (
							<section className="collection-section" aria-labelledby="goals-heading">
								<div className="collection-section-header">
									<h2 id="goals-heading">目标</h2>
									<span>{activeGoals.length} 个进行中</span>
								</div>
								{activeGoals.length > 0 ? (
									<ul id="active-goals" className="entry-list">
										{activeGoals.map((goal) => (
											<EntryRow
												key={goal.id}
												title={goal.title}
												meta={`${goal.trackerIds.length} 个追踪项 · ${goal.materials.length} 条参考资料`}
												tail={goal.area ?? "进行中"}
												marker="goal"
												disabled={busy}
												onOpen={() => navigate(`/goals/${goal.id}`)}
											/>
										))}
									</ul>
								) : (
									<p id="goals-empty" className="collection-empty">
										暂无进行中的目标，可在对话中告诉助理想达成的结果。
									</p>
								)}
								{endedGoals.length > 0 && (
									<details className="ended-goals" open={selectedGoal?.state === "ended"}>
										<summary>
											已结束目标 <span>{endedGoals.length}</span>
										</summary>
										<ul id="ended-goals" className="entry-list">
											{endedGoals.map((goal) => (
												<EntryRow
													key={goal.id}
													title={goal.title}
													meta={`${goal.trackerIds.length} 个追踪项 · ${goal.materials.length} 条参考资料`}
													tail="已结束"
													marker="ended"
													disabled={busy}
													onOpen={() => navigate(`/goals/${goal.id}`)}
												/>
											))}
										</ul>
									</details>
								)}
							</section>
						)}

						{filter !== "goals" && (
							<section className="collection-section" aria-labelledby="trackers-heading">
								<div className="collection-section-header">
									<h2 id="trackers-heading">追踪项</h2>
									<span>
										{snapshot.start === snapshot.currentWeek ? "本周" : "所选周"} ·{" "}
										{formatWeekRange(snapshot.start, snapshot.end)}
									</span>
								</div>
								{snapshot.trackers.length > 0 ? (
									<ul id="trackers" className="entry-list">
										{snapshot.trackers.map((tracker) => (
											<EntryRow
												key={tracker.id}
												title={tracker.name}
												meta={`${formatTrackerRule(tracker)} · ${formatTrackerSchedule(tracker)}`}
												tail={formatTrackerSummary(tracker)}
												marker="tracker"
												accentTail={tracker.count !== null}
												tailClassName="goal-count"
												disabled={busy}
												onOpen={() => navigate(`/trackers/${tracker.id}`)}
											/>
										))}
									</ul>
								) : (
									<p id="trackers-empty" className="collection-empty">
										暂无追踪项，可在对话中告诉助理需要持续观察什么。
									</p>
								)}
							</section>
						)}
					</>
				)}

				{snapshot &&
					route.kind === "goal" &&
					(selectedGoal ? (
						<GoalDetail
							key={selectedGoal.id}
							goal={selectedGoal}
							trackers={snapshot.trackers}
							workouts={snapshot.workouts}
							weekStart={snapshot.start}
							weekEnd={snapshot.end}
							currentWeek={snapshot.currentWeek}
							timeZone={snapshot.timeZone}
							busy={busy}
							onNavigate={navigate}
							onSave={(title, area) =>
								mutate(
									`/api/goals/${selectedGoal.id}/edit`,
									{ title, area: area || null },
									() => "目标信息已保存。",
								)
							}
							onToggleState={() => {
								const ending = selectedGoal.state === "active";
								void mutate(
									`/api/goals/${selectedGoal.id}/state`,
									{ state: ending ? "ended" : "active" },
									() => (ending ? "目标已结束，追踪状态未变。" : "目标已恢复。"),
								);
							}}
							onAddMaterial={(text) =>
								mutate(`/api/goals/${selectedGoal.id}/materials`, { text }, () => "参考资料已保存。")
							}
							onDeleteMaterial={(item) => setDeletingMaterial({ goalId: selectedGoal.id, item })}
							onLinkTracker={(trackerId) => handleLinkReference(selectedGoal.id, "tracker", trackerId, "link")}
							onUnlinkTracker={(trackerId) =>
								void handleLinkReference(selectedGoal.id, "tracker", trackerId, "unlink")
							}
							onLinkRecord={(recordId, action) =>
								void handleLinkReference(selectedGoal.id, "record", recordId, action)
							}
							onEditWorkout={editWorkout}
							onDeleteWorkout={setDeletingWorkout}
							onWeekChange={(requestedWeek) => void load(requestedWeek)}
						/>
					) : (
						<NotFound onBack={() => navigate("/")} />
					))}

				{snapshot &&
					route.kind === "tracker" &&
					(selectedTracker ? (
						<TrackerDetail
							key={selectedTracker.id}
							tracker={selectedTracker}
							goals={snapshot.goals}
							workouts={snapshot.workouts}
							weekStart={snapshot.start}
							weekEnd={snapshot.end}
							currentWeek={snapshot.currentWeek}
							timeZone={snapshot.timeZone}
							busy={busy}
							onNavigate={navigate}
							onSaveRule={(rule: RunRule) =>
								mutate(
									`/api/goals/trackers/${selectedTracker.id}/rule`,
									{ rule, revision: selectedTracker.revision },
									() => "统计口径已保存，历史已重算。",
								)
							}
							onTogglePause={() =>
								void mutate(
									`/api/goals/trackers/${selectedTracker.id}/state`,
									{ state: selectedTracker.paused ? "active" : "paused" },
									() => (selectedTracker.paused ? "追踪项已恢复。" : "追踪项已暂停。"),
								)
							}
							onEditWorkout={editWorkout}
							onDeleteWorkout={setDeletingWorkout}
							onWeekChange={(requestedWeek) => void load(requestedWeek)}
						/>
					) : (
						<NotFound onBack={() => navigate("/")} />
					))}
			</main>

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
							onChange={(event) => setWorkoutActivity(event.target.value as BuiltinActivity)}
						>
							{(Object.entries(activityLabels) as [BuiltinActivity, string][]).map(([value, label]) => (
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
							categoryLabel(deletingWorkout.activity),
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
