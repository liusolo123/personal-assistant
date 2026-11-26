import { type FormEvent, type ReactNode, useState } from "react";
import {
	categoryLabel,
	formatTrackerRule,
	formatTrackerSchedule,
	formatTrackerSummary,
	formatWeekRange,
	type Goal,
	type GoalMaterial,
	isBuiltinWorkout,
	matchesTracker,
	type RunRule,
	ruleLabels,
	shiftDay,
	type Tracker,
	trendDirectionLabels,
	type Workout,
} from "./types.ts";

type Navigate = (path: string) => void;
type SaveResult = Promise<boolean>;

function Chevron() {
	return (
		<svg className="entry-chevron" viewBox="0 0 16 16" fill="none" aria-hidden="true">
			<path d="m6 3 5 5-5 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
		</svg>
	);
}

type EntryRowProps = {
	title: string;
	meta: string;
	tail: string;
	marker: "goal" | "tracker" | "ended";
	accentTail?: boolean;
	tailClassName?: string;
	action?: ReactNode;
	disabled?: boolean;
	onOpen: () => void;
};

export function EntryRow({
	title,
	meta,
	tail,
	marker,
	accentTail = false,
	tailClassName,
	action,
	disabled = false,
	onOpen,
}: EntryRowProps) {
	return (
		<li className={action ? "entry-with-action" : undefined}>
			<button type="button" className="entry-row" aria-label={`管理：${title}`} disabled={disabled} onClick={onOpen}>
				<span className="entry-marker" data-kind={marker} aria-hidden="true" />
				<span className="entry-copy">
					<span className="entry-title">{title}</span>
					<span className="entry-meta">{meta}</span>
				</span>
				<span
					className={tailClassName ? `entry-tail ${tailClassName}` : "entry-tail"}
					data-accent={accentTail ? "true" : undefined}
				>
					{tail}
				</span>
				<Chevron />
			</button>
			{action}
		</li>
	);
}

function WeekControls({
	start,
	currentWeek,
	busy,
	onChange,
}: {
	start: string;
	currentWeek: string;
	busy: boolean;
	onChange: (week?: string) => void;
}) {
	return (
		<fieldset className="week-controls" aria-label="选择周" disabled={busy}>
			<button type="button" id="prev-week" className="btn" onClick={() => onChange(shiftDay(start, -7))}>
				上一周
			</button>
			{start !== currentWeek && (
				<button type="button" id="current-week" className="btn" onClick={() => onChange()}>
					本周
				</button>
			)}
			<button
				type="button"
				id="next-week"
				className="btn"
				disabled={start >= currentWeek}
				onClick={() => onChange(shiftDay(start, 7))}
			>
				下一周
			</button>
		</fieldset>
	);
}

type WorkoutListProps = {
	records: Workout[];
	goal?: Goal;
	busy: boolean;
	onLinkRecord?: (recordId: string, action: "link" | "unlink") => void;
	onEdit: (workout: Workout) => void;
	onDelete: (workout: Workout) => void;
};

function WorkoutList({ records, goal, busy, onLinkRecord, onEdit, onDelete }: WorkoutListProps) {
	return (
		<ul id="workouts" className="record-list">
			{records.map((workout) => {
				const linked = goal?.recordIds.includes(workout.id) ?? false;
				const cat = categoryLabel(workout.activity);
				const metricSuffix =
					workout.value !== null ? ` · ${workout.value}${workout.unit ? ` ${workout.unit}` : ""}` : "";
				const label = `${workout.day} ${cat}`;
				const editable = isBuiltinWorkout(workout);
				return (
					<li key={workout.id}>
						<div className="record-copy">
							<strong>
								{cat}
								{metricSuffix}
							</strong>
							<p>{workout.notes || "无备注"}</p>
						</div>
						<div className="record-side">
							<time dateTime={workout.time ? `${workout.day}T${workout.time}` : workout.day}>
								{workout.day} {workout.time}
							</time>
							<div className="record-actions">
								{goal && onLinkRecord && (
									<button
										type="button"
										className="row-text-action"
										disabled={busy}
										aria-label={`${linked ? "解除关联" : "关联到目标"}：${label}`}
										onClick={() => onLinkRecord(workout.id, linked ? "unlink" : "link")}
									>
										{linked ? "解除关联" : "关联到目标"}
									</button>
								)}
								{editable && (
									<>
										<button
											type="button"
											className="row-text-action"
											disabled={busy}
											aria-label={`编辑训练记录：${label}`}
											onClick={() => onEdit(workout)}
										>
											编辑
										</button>
										<button
											type="button"
											className="row-text-action danger-action"
											disabled={busy}
											aria-label={`删除训练记录：${label}`}
											onClick={() => onDelete(workout)}
										>
											删除
										</button>
									</>
								)}
							</div>
						</div>
					</li>
				);
			})}
		</ul>
	);
}

type GoalDetailProps = {
	goal: Goal;
	trackers: Tracker[];
	workouts: Workout[];
	weekStart: string;
	weekEnd: string;
	currentWeek: string;
	timeZone: string;
	busy: boolean;
	onNavigate: Navigate;
	onSave: (title: string, area: string) => SaveResult;
	onToggleState: () => void;
	onAddMaterial: (text: string) => SaveResult;
	onDeleteMaterial: (item: GoalMaterial) => void;
	onLinkTracker: (trackerId: string) => SaveResult;
	onUnlinkTracker: (trackerId: string) => void;
	onLinkRecord: (recordId: string, action: "link" | "unlink") => void;
	onEditWorkout: (workout: Workout) => void;
	onDeleteWorkout: (workout: Workout) => void;
	onWeekChange: (week?: string) => void;
};

export function GoalDetail({
	goal,
	trackers,
	workouts,
	weekStart,
	weekEnd,
	currentWeek,
	timeZone,
	busy,
	onNavigate,
	onSave,
	onToggleState,
	onAddMaterial,
	onDeleteMaterial,
	onLinkTracker,
	onUnlinkTracker,
	onLinkRecord,
	onEditWorkout,
	onDeleteWorkout,
	onWeekChange,
}: GoalDetailProps) {
	const [editing, setEditing] = useState(false);
	const [title, setTitle] = useState(goal.title);
	const [area, setArea] = useState(goal.area ?? "");
	const [materialOpen, setMaterialOpen] = useState(false);
	const [materialText, setMaterialText] = useState("");
	const [linkTrackerId, setLinkTrackerId] = useState("");
	const linkedTrackers = trackers.filter(({ id }) => goal.trackerIds.includes(id));
	const unlinkedTrackers = trackers.filter(({ id }) => !goal.trackerIds.includes(id));

	async function handleSave(event: FormEvent) {
		event.preventDefault();
		if (!title.trim()) return;
		if (await onSave(title.trim(), area.trim())) setEditing(false);
	}

	async function handleMaterial(event: FormEvent) {
		event.preventDefault();
		if (!materialText.trim()) return;
		if (await onAddMaterial(materialText.trim())) {
			setMaterialText("");
			setMaterialOpen(false);
		}
	}

	return (
		<div id="goal-detail" className="detail-view">
			<button type="button" className="goals-back" onClick={() => onNavigate("/")}>
				<span aria-hidden="true">←</span> 目标与追踪
			</button>
			<header className="detail-header">
				<div className="detail-heading">
					<h1 id="goal-name" className="detail-title">
						{goal.title}
					</h1>
					<p id="goal-state" className="detail-subtitle">
						{goal.state === "active" ? "进行中" : "已结束"}
						{goal.area ? ` · ${goal.area}` : ""} · {goal.trackerIds.length} 个关联追踪项
					</p>
				</div>
				<div className="detail-actions">
					<button type="button" id="change-goal-state" className="btn" disabled={busy} onClick={onToggleState}>
						{goal.state === "active" ? "结束目标" : "恢复目标"}
					</button>
					<button
						type="button"
						id="edit-goal"
						className="btn btn-primary"
						disabled={busy}
						onClick={() => {
							if (editing) {
								setTitle(goal.title);
								setArea(goal.area ?? "");
							}
							setEditing((value) => !value);
						}}
					>
						{editing ? "取消编辑" : "编辑目标"}
					</button>
				</div>
			</header>

			{editing && (
				<form id="edit-goal-form" className="detail-edit-form" onSubmit={(event) => void handleSave(event)}>
					<div className="field">
						<label htmlFor="edit-goal-title">目标名称</label>
						<input
							id="edit-goal-title"
							maxLength={60}
							value={title}
							required
							onChange={(event) => setTitle(event.target.value)}
						/>
					</div>
					<div className="field">
						<label htmlFor="edit-goal-area">领域（选填）</label>
						<input
							id="edit-goal-area"
							maxLength={60}
							value={area}
							placeholder="例如：健康"
							onChange={(event) => setArea(event.target.value)}
						/>
					</div>
					<div className="detail-form-actions">
						<button type="submit" id="save-goal-edit" className="btn btn-primary" disabled={busy}>
							保存修改
						</button>
					</div>
				</form>
			)}

			<section className="detail-section" id="goal-references" aria-labelledby="goal-trackers-heading">
				<div className="detail-section-header">
					<div>
						<h2 id="goal-trackers-heading">关联追踪</h2>
						<p>追踪独立运行，解除关联不会删除历史记录。</p>
					</div>
					<span className="section-count">{linkedTrackers.length} 项</span>
				</div>
				{linkedTrackers.length > 0 ? (
					<ul className="entry-list">
						{linkedTrackers.map((tracker) => (
							<EntryRow
								key={tracker.id}
								title={tracker.name}
								meta={formatTrackerRule(tracker)}
								tail={formatTrackerSummary(tracker)}
								marker="tracker"
								accentTail={tracker.count !== null}
								tailClassName="goal-count"
								disabled={busy}
								action={
									<button
										type="button"
										className="row-text-action"
										disabled={busy}
										aria-label={`解除关联：${tracker.name}`}
										onClick={() => onUnlinkTracker(tracker.id)}
									>
										解除关联
									</button>
								}
								onOpen={() => onNavigate(`/trackers/${tracker.id}`)}
							/>
						))}
					</ul>
				) : (
					<p className="detail-empty">暂未关联追踪项。</p>
				)}
				{unlinkedTrackers.length > 0 && (
					<form
						className="link-tracker-form"
						onSubmit={(event) => {
							event.preventDefault();
							if (!linkTrackerId) return;
							void onLinkTracker(linkTrackerId).then((saved) => {
								if (saved) setLinkTrackerId("");
							});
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
						<button type="submit" className="btn" disabled={busy || !linkTrackerId}>
							关联到目标
						</button>
					</form>
				)}
			</section>

			<section className="detail-section" aria-labelledby="goal-materials-heading">
				<div className="detail-section-header">
					<div>
						<h2 id="goal-materials-heading">参考资料</h2>
						<p>保存训练计划、注意事项和与目标有关的背景。</p>
					</div>
					<button
						type="button"
						id="open-new-material"
						className="row-text-action"
						disabled={busy}
						onClick={() => {
							if (materialOpen) setMaterialText("");
							setMaterialOpen((value) => !value);
						}}
					>
						{materialOpen ? "取消添加" : "添加资料"}
					</button>
				</div>
				{materialOpen && (
					<form id="material-form" className="material-form" onSubmit={(event) => void handleMaterial(event)}>
						<div className="field">
							<label htmlFor="material-text">资料内容</label>
							<textarea
								id="material-text"
								rows={3}
								maxLength={4000}
								value={materialText}
								required
								onChange={(event) => setMaterialText(event.target.value)}
							/>
						</div>
						<button type="submit" className="btn btn-primary" disabled={busy}>
							保存资料
						</button>
					</form>
				)}
				{goal.materials.length > 0 ? (
					<ul id="materials" className="material-list">
						{goal.materials.map((item) => (
							<li key={item.id}>
								<span>{item.text}</span>
								<button
									type="button"
									className="row-text-action danger-action"
									disabled={busy}
									aria-label={`删除资料：${item.text.slice(0, 40)}`}
									onClick={() => onDeleteMaterial(item)}
								>
									删除
								</button>
							</li>
						))}
					</ul>
				) : (
					<p id="materials-empty" className="detail-empty">
						暂无参考资料。
					</p>
				)}
			</section>

			<section className="detail-section" id="workout-section" aria-labelledby="goal-records-heading">
				<div className="detail-section-header">
					<div>
						<h2 id="goal-records-heading">训练记录（所选周）</h2>
						<p>
							{formatWeekRange(weekStart, weekEnd)} · {timeZone} · 已关联 {goal.recordIds.length} 条
						</p>
					</div>
					<WeekControls start={weekStart} currentWeek={currentWeek} busy={busy} onChange={onWeekChange} />
				</div>
				{workouts.length > 0 ? (
					<WorkoutList
						records={workouts}
						goal={goal}
						busy={busy}
						onLinkRecord={onLinkRecord}
						onEdit={onEditWorkout}
						onDelete={onDeleteWorkout}
					/>
				) : (
					<p id="workouts-empty" className="detail-empty">
						所选周暂无训练记录。
					</p>
				)}
			</section>
		</div>
	);
}

type TrackerDetailProps = {
	tracker: Tracker;
	goals: Goal[];
	workouts: Workout[];
	weekStart: string;
	weekEnd: string;
	currentWeek: string;
	timeZone: string;
	busy: boolean;
	onNavigate: Navigate;
	onSaveRule: (rule: RunRule) => SaveResult;
	onTogglePause: () => void;
	onEditWorkout: (workout: Workout) => void;
	onDeleteWorkout: (workout: Workout) => void;
	onWeekChange: (week?: string) => void;
};

export function TrackerDetail({
	tracker,
	goals,
	workouts,
	weekStart,
	weekEnd,
	currentWeek,
	timeZone,
	busy,
	onNavigate,
	onSaveRule,
	onTogglePause,
	onEditWorkout,
	onDeleteWorkout,
	onWeekChange,
}: TrackerDetailProps) {
	const [editing, setEditing] = useState(false);
	const [rule, setRule] = useState<RunRule>(tracker.rule ?? "all");
	const records = workouts.filter((workout) => matchesTracker(workout, tracker));
	const linkedGoals = goals.filter((goal) => goal.trackerIds.includes(tracker.id));
	const weekDays = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"].map((label, index) => {
		const day = shiftDay(weekStart, index);
		return {
			day,
			label,
			active: workouts.some((workout) => workout.day === day && matchesTracker(workout, tracker)),
		};
	});
	const latestPoint = tracker.trend?.latest ?? null;
	const trendPoints = tracker.trend?.points ?? [];

	return (
		<div id="tracker-detail" className="detail-view">
			<button type="button" className="goals-back" onClick={() => onNavigate("/")}>
				<span aria-hidden="true">←</span> 目标与追踪
			</button>
			<header className="detail-header">
				<div className="detail-heading">
					<h1 className="detail-title">{tracker.name}</h1>
					<p className="detail-subtitle">
						{formatTrackerRule(tracker)} · {formatTrackerSchedule(tracker)}
					</p>
				</div>
				<div className="detail-actions">
					{tracker.rule !== null && (
						<button
							type="button"
							className="btn"
							disabled={busy}
							aria-label={`修改「${tracker.name}」的统计口径`}
							onClick={() => {
								if (editing && tracker.rule) setRule(tracker.rule);
								setEditing((value) => !value);
							}}
						>
							{editing ? "取消修改" : "修改口径"}
						</button>
					)}
					<button
						type="button"
						className="btn btn-primary"
						disabled={busy}
						aria-label={`${tracker.paused ? "恢复" : "暂停"}「${tracker.name}」`}
						onClick={onTogglePause}
					>
						{tracker.paused ? "恢复追踪" : "暂停追踪"}
					</button>
				</div>
			</header>

			{editing && tracker.rule !== null && (
				<form
					id="edit-tracker-form"
					className="detail-edit-form"
					onSubmit={(event) => {
						event.preventDefault();
						void onSaveRule(rule).then((saved) => {
							if (saved) setEditing(false);
						});
					}}
				>
					<div className="field">
						<label htmlFor="edit-tracker-rule">统计口径</label>
						<select
							id="edit-tracker-rule"
							value={rule}
							disabled={busy}
							onChange={(event) => setRule(event.target.value as RunRule)}
						>
							{(Object.entries(ruleLabels) as [RunRule, string][]).map(([value, label]) => (
								<option key={value} value={value}>
									{label}
								</option>
							))}
						</select>
					</div>
					<p className="form-note">保存后将按同一口径重算历史，原始记录不变。</p>
					<div className="detail-form-actions">
						<button type="submit" className="btn btn-primary" disabled={busy}>
							保存并重算
						</button>
					</div>
				</form>
			)}

			<section className="detail-section tracker-overview" aria-labelledby="tracker-week-heading">
				<div className="detail-section-header">
					<div>
						<h2 id="tracker-week-heading">{tracker.metric === "value_trend" ? "近期趋势" : "每周记录"}</h2>
						<p>
							{weekStart} 至 {weekEnd} · {timeZone}
						</p>
					</div>
					<WeekControls start={weekStart} currentWeek={currentWeek} busy={busy} onChange={onWeekChange} />
				</div>
				{tracker.metric === "value_trend" ? (
					<div className="tracker-week-summary">
						<div className="tracker-total" data-zero={latestPoint === null ? "true" : undefined}>
							<strong>
								{tracker.count === null
									? "—"
									: latestPoint
										? `${latestPoint.value}${latestPoint.unit ? ` ${latestPoint.unit}` : ""}`
										: "—"}
							</strong>
							<span className="goal-count">
								{tracker.count === null
									? "暂停期间"
									: latestPoint
										? `最近 ${latestPoint.day} · ${trendDirectionLabels[tracker.trend?.direction ?? "insufficient"]}`
										: "暂无符合口径的数值记录"}
							</span>
						</div>
						{trendPoints.length > 0 && (
							<ul className="record-list" aria-label="近期数值记录">
								{[...trendPoints].reverse().map((point) => (
									<li key={point.id}>
										<div className="record-copy">
											<strong>
												{point.value}
												{point.unit ? ` ${point.unit}` : ""}
											</strong>
											<p>{point.notes || "无备注"}</p>
										</div>
										<div className="record-side">
											<time dateTime={point.time ? `${point.day}T${point.time}` : point.day}>
												{point.day} {point.time}
											</time>
										</div>
									</li>
								))}
							</ul>
						)}
					</div>
				) : (
					<div className="tracker-week-summary">
						<div
							className="tracker-total"
							data-zero={
								(tracker.metric === "weekly_sum" ? tracker.sum === 0 : tracker.count === 0) ? "true" : undefined
							}
						>
							<strong>
								{tracker.count === null
									? "—"
									: tracker.metric === "weekly_sum"
										? `${tracker.sum ?? 0}${tracker.unit ? ` ${tracker.unit}` : ""}`
										: tracker.count}
							</strong>
							<span className="goal-count">{formatTrackerSummary(tracker)}</span>
						</div>
						<ul className="week-days" aria-label="本周每日记录">
							{weekDays.map(({ day, label, active }) => (
								<li
									key={day}
									className="week-day"
									data-active={active ? "true" : undefined}
									aria-label={`${label} ${day}，${active ? "有记录" : "无记录"}`}
								>
									<span>{label}</span>
									<strong>{day.slice(-2)}</strong>
								</li>
							))}
						</ul>
					</div>
				)}
				{(tracker.pausedDays.length > 0 || tracker.legacyScope === 1) && (
					<div className="tracker-notes">
						{tracker.pausedDays.length > 0 && <p>所选周暂停日期：{tracker.pausedDays.join("、")}</p>}
						{tracker.legacyScope === 1 && <p>旧版历史范围：不含迁移前未归到运动的训练。</p>}
					</div>
				)}
			</section>

			<section className="detail-section" aria-labelledby="tracker-records-heading">
				<div className="detail-section-header">
					<div>
						<h2 id="tracker-records-heading">符合当前口径的训练</h2>
						<p>原始记录按训练类型筛选；统计仍遵循暂停日期与旧版历史范围。</p>
					</div>
					<span className="section-count">{records.length} 条</span>
				</div>
				{records.length > 0 ? (
					<WorkoutList records={records} busy={busy} onEdit={onEditWorkout} onDelete={onDeleteWorkout} />
				) : (
					<p id="workouts-empty" className="detail-empty">
						所选周暂无符合口径的训练记录。
					</p>
				)}
			</section>

			<section className="detail-section" aria-labelledby="tracker-goals-heading">
				<div className="detail-section-header">
					<div>
						<h2 id="tracker-goals-heading">关联目标</h2>
						<p>同一追踪项可以被多个目标引用。</p>
					</div>
					<span className="section-count">{linkedGoals.length} 个</span>
				</div>
				{linkedGoals.length > 0 ? (
					<ul className="entry-list">
						{linkedGoals.map((goal) => (
							<EntryRow
								key={goal.id}
								title={goal.title}
								meta={goal.area ?? "未设置领域"}
								tail={goal.state === "active" ? "进行中" : "已结束"}
								marker={goal.state === "active" ? "goal" : "ended"}
								disabled={busy}
								onOpen={() => onNavigate(`/goals/${goal.id}`)}
							/>
						))}
					</ul>
				) : (
					<p className="detail-empty">暂未关联目标，可进入任一目标详情页添加关联。</p>
				)}
			</section>
		</div>
	);
}

export function NotFound({ onBack }: { onBack: () => void }) {
	return (
		<div className="not-found">
			<h1>没有找到这个条目</h1>
			<p>它可能已被移除，或当前链接不完整。</p>
			<button type="button" className="btn btn-primary" onClick={onBack}>
				返回目标与追踪
			</button>
		</div>
	);
}
