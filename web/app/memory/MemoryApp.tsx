import { type FormEvent, useCallback, useEffect, useState } from "react";
import { Modal } from "../shared/Modal.tsx";
import { apiRequest, isSessionEnded } from "../shared/session.ts";

type MemoryKind = "statement" | "inference";
type ChangeKind = "remember" | "correct" | "forget" | "edit" | "learn" | "infer" | "confirm" | "undo" | "migrate";

type MemoryEntry = { id: string; text: string; kind: MemoryKind | null };
type MemoryChange = {
	at: number;
	kind: ChangeKind;
	source: string | null;
	revision: number;
	undoEntry: string | null;
};
type ReflectionStatus =
	| "succeeded"
	| "skipped_no_new_messages"
	| "skipped_needs_review"
	| "skipped_disabled"
	| "failed";

type MemoryReflection = {
	enabled: boolean;
	timeZone: string;
	windowStart: string;
	windowEnd: string;
	lastRunAt: number | null;
	lastStatus: ReflectionStatus | null;
	lastAddedCount: number;
	lastUpdatedCount: number;
	lastErrorSummary: string | null;
};
type MemorySnapshot = {
	markdown: string;
	version: string;
	entries: MemoryEntry[];
	changes: MemoryChange[];
	forgottenAt: number | null;
	needsReview: boolean;
	reflection: MemoryReflection;
};

type MemoryApiResult =
	| (MemorySnapshot & { kind?: undefined; error?: string })
	| { kind: "conflict" | "unavailable"; latest: MemorySnapshot; error?: string };

const changeLabels: Record<ChangeKind, string> = {
	remember: "记住",
	correct: "更正",
	forget: "忘记",
	edit: "手动保存",
	learn: "自动记住",
	infer: "新增推测",
	confirm: "确认推测",
	undo: "撤销",
	migrate: "整理为两节",
};

const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });

function reflectionSummary(reflection: MemoryReflection): string {
	const at = (text: string) =>
		reflection.lastRunAt === null ? text : `上次复盘：${dateFormat.format(reflection.lastRunAt)} · ${text}`;
	let last: string;
	switch (reflection.lastStatus) {
		case null:
			last = "尚未运行";
			break;
		case "succeeded": {
			const counts = [`新增 ${reflection.lastAddedCount} 条`];
			if (reflection.lastUpdatedCount > 0) counts.push(`更新 ${reflection.lastUpdatedCount} 条`);
			last = at(`${counts.join("、")}推测`);
			break;
		}
		case "skipped_no_new_messages":
			last = at("无新消息已跳过");
			break;
		case "skipped_needs_review":
			last = "已暂停：长期记忆需整理";
			break;
		case "skipped_disabled":
			last = "今日未运行";
			break;
		case "failed":
			last = `上次复盘失败：${reflection.lastErrorSummary ?? "原因未知"}`;
			break;
	}
	if (reflection.enabled) return last;
	return last === "尚未运行" ? "已关闭" : `已关闭 · ${last}`;
}

type MemoryAppProps = {
	registerLeaveGuard: (guard: ((proceed: () => void) => boolean) | null) => void;
};

type PendingDiscard = { kind: "tab" } | { kind: "leave"; proceed: () => void };

export function MemoryApp({ registerLeaveGuard }: MemoryAppProps) {
	const [tab, setTab] = useState<"entries" | "raw">("entries");
	const [snapshot, setSnapshot] = useState<MemorySnapshot | undefined>();
	const [draft, setDraft] = useState("");
	const [latest, setLatest] = useState<MemorySnapshot | undefined>();
	const [busy, setBusy] = useState(false);
	const [status, setStatus] = useState<{ text: string; error: boolean }>({
		text: "正在读取记忆。",
		error: false,
	});
	const [pendingForget, setPendingForget] = useState<{ id: string; text: string; version: string } | undefined>();
	const [pendingDiscard, setPendingDiscard] = useState<PendingDiscard | null>(null);
	const [reflectionBusy, setReflectionBusy] = useState(false);

	const dirty = snapshot !== undefined && draft !== snapshot.markdown;
	const hasConflict = Boolean(latest);

	const runRequest = useCallback(async (path: string, body?: object) => {
		setBusy(true);
		try {
			const response = await apiRequest<MemoryApiResult>(path, body);
			const data = response.data;
			if (data.kind === "conflict") {
				setLatest(data.latest);
				setStatus({ text: "记忆已在别处更新，本次操作未执行。请对照最新版；草稿未被覆盖。", error: true });
			} else if (data.kind === "unavailable") {
				setLatest(undefined);
				setSnapshot(data.latest);
				setDraft(data.latest.markdown);
				setStatus({ text: "此变更已过期或已被后续操作覆盖，无法撤销。", error: true });
			} else if (!response.ok || !("markdown" in data)) {
				setStatus({ text: data.error ?? "操作未完成，请重试。", error: true });
			} else {
				setLatest(undefined);
				setSnapshot(data);
				setDraft(data.markdown);
				setStatus({
					text: path.endsWith("/forget")
						? "已忘记。"
						: path.endsWith("/confirm")
							? "已转为陈述。"
							: path.endsWith("/undo")
								? "已撤销此变更。"
								: body
									? "已保存。"
									: "",
					error: false,
				});
			}
		} catch {
			setStatus({ text: "无法连接服务器，请重试。", error: true });
		} finally {
			setBusy(false);
		}
	}, []);

	useEffect(() => {
		void runRequest("/api/memory");
	}, [runRequest]);

	useEffect(() => {
		const onBeforeUnload = (event: BeforeUnloadEvent) => {
			if (isSessionEnded() || !dirty) return;
			event.preventDefault();
			event.returnValue = true;
		};
		window.addEventListener("beforeunload", onBeforeUnload);
		return () => window.removeEventListener("beforeunload", onBeforeUnload);
	}, [dirty]);

	useEffect(() => {
		if (tab !== "raw" || (!dirty && !hasConflict)) {
			registerLeaveGuard(null);
			return;
		}
		registerLeaveGuard((proceed) => {
			setPendingDiscard({ kind: "leave", proceed });
			return false;
		});
		return () => registerLeaveGuard(null);
	}, [tab, dirty, hasConflict, registerLeaveGuard]);

	function handleSwitchTab(next: "entries" | "raw") {
		if (next === tab) return;
		if (tab === "raw" && next === "entries" && (dirty || hasConflict)) {
			setPendingDiscard({ kind: "tab" });
			return;
		}
		setTab(next);
	}

	function handleSaveRaw(event: FormEvent) {
		event.preventDefault();
		if (!snapshot || busy || hasConflict || !dirty) return;
		void runRequest("/api/memory", { version: snapshot.version, markdown: draft });
	}

	function handleRevertDraft() {
		if (!snapshot) return;
		setLatest(undefined);
		setDraft(snapshot.markdown);
		setStatus({ text: "已还原草稿。", error: false });
	}

	function handleKeepDraftWithLatest() {
		if (!latest) return;
		const keepDraft = draft !== latest.markdown;
		setSnapshot(latest);
		setLatest(undefined);
		if (!keepDraft) setDraft(latest.markdown);
		setStatus({
			text: keepDraft ? "已采用最新版本作为保存基准，草稿未合并。" : "已载入最新版。",
			error: false,
		});
	}

	function handleAcceptLatest() {
		if (!latest) return;
		setSnapshot(latest);
		setDraft(latest.markdown);
		setLatest(undefined);
		setStatus({ text: "已采用服务器最新版，草稿已放弃。", error: false });
	}

	async function handleToggleReflection(next: boolean) {
		if (!snapshot || reflectionBusy) return;
		const previous = snapshot.reflection;
		setReflectionBusy(true);
		setSnapshot({ ...snapshot, reflection: { ...previous, enabled: next } });
		try {
			const response = await apiRequest<MemoryReflection & { error?: string }>(
				"/api/memory/reflection",
				{ enabled: next },
				"PUT",
			);
			if (!response.ok) throw new Error(response.data.error ?? "夜间复盘设置未保存，请重试。");
			const reflection = response.data;
			setSnapshot((current) => (current ? { ...current, reflection } : current));
			setStatus({ text: next ? "已开启夜间复盘。" : "已关闭夜间复盘。", error: false });
		} catch (error) {
			setSnapshot((current) =>
				current ? { ...current, reflection: { ...current.reflection, enabled: previous.enabled } } : current,
			);
			setStatus({
				text: error instanceof Error ? error.message : "夜间复盘设置未保存，请重试。",
				error: true,
			});
		} finally {
			setReflectionBusy(false);
		}
	}

	const statements = snapshot?.entries.filter(({ kind }) => kind !== "inference") ?? [];
	const inferences = snapshot?.entries.filter(({ kind }) => kind === "inference") ?? [];
	const listActionsDisabled = busy || dirty || hasConflict;

	return (
		<div className="memory-shell">
			<main className="page-main" aria-labelledby="memory-title">
				<div className="page-header memory-toolbar">
					<div className="segmented" role="tablist" aria-label="记忆视图切换">
						<button
							id="tab-entries"
							type="button"
							role="tab"
							aria-selected={tab === "entries"}
							onClick={() => handleSwitchTab("entries")}
						>
							条目视图
							{snapshot ? ` (${snapshot.entries.length})` : ""}
						</button>
						<button
							id="tab-raw"
							type="button"
							role="tab"
							aria-selected={tab === "raw"}
							onClick={() => handleSwitchTab("raw")}
						>
							原始 MEMORY.md
							{dirty ? " · 未保存" : ""}
						</button>
					</div>
				</div>

				{snapshot && (
					<section className="reflection-bar" aria-labelledby="reflection-title">
						<div className="reflection-switch-block">
							<label className="reflection-switch" htmlFor="reflection-enabled">
								<input
									id="reflection-enabled"
									type="checkbox"
									role="switch"
									aria-checked={snapshot.reflection.enabled}
									checked={snapshot.reflection.enabled}
									disabled={reflectionBusy}
									onChange={(event) => void handleToggleReflection(event.target.checked)}
								/>
								<span className="reflection-track" aria-hidden="true">
									<span className="reflection-thumb" />
								</span>
								<span id="reflection-title">夜间复盘</span>
							</label>
							<p className="reflection-hint">
								每天 {snapshot.reflection.windowStart} 自动整理跨会话推测，只写入「推测」。
							</p>
						</div>
						<p id="reflection-status" className="reflection-status">
							{reflectionSummary(snapshot.reflection)}
						</p>
					</section>
				)}

				{(status.text || !snapshot || snapshot.needsReview) && (
					<div className="status-bar" data-error={status.error ? "true" : undefined}>
						<div>
							<output id="memory-status" className="status-text" hidden={!status.text}>
								{status.text}
							</output>
							{snapshot?.needsReview && (
								<p id="memory-review" className="status-text">
									清单较长，建议合并重复条目。已暂停自动新增推测。
								</p>
							)}
						</div>
						{!snapshot && (
							<button
								id="retry-memory"
								type="button"
								className="btn btn-subtle"
								disabled={busy}
								onClick={() => void runRequest("/api/memory")}
							>
								重新读取
							</button>
						)}
					</div>
				)}

				{snapshot && (
					<div className="memory-grid">
						<div className="memory-main-col">
							{tab === "entries" ? (
								<>
									<section className="card" aria-labelledby="statements-title">
										<div className="card-header">
											<h2 id="statements-title" className="card-title">
												用户陈述
												<span id="statement-count" className="badge">
													{statements.length}
												</span>
											</h2>
										</div>
										<p className="section-hint">
											此处为只读清单；如需新增或修改内容，请切换到「原始 MEMORY.md」。
										</p>
										{statements.length === 0 ? (
											<p className="muted" style={{ margin: 0 }}>
												暂无用户陈述条目。
											</p>
										) : (
											<ul id="memory-statements" className="memory-list">
												{statements.map(({ id, text }) => (
													<li key={id}>
														<p className="memory-entry-body">{text}</p>
														<button
															type="button"
															className="btn btn-danger memory-forget"
															disabled={listActionsDisabled}
															aria-label={`忘记：${text.slice(0, 80)}`}
															onClick={() => setPendingForget({ id, text, version: snapshot.version })}
														>
															忘记
														</button>
													</li>
												))}
											</ul>
										)}
									</section>

									<section className="card" aria-labelledby="inferences-title">
										<div className="card-header">
											<h2 id="inferences-title" className="card-title">
												推测
												<span id="inference-count" className="badge badge-dashed">
													{inferences.length}
												</span>
											</h2>
										</div>
										<p className="section-hint">
											由助理根据多次一致记录概括，可一键转为陈述，或在对话中确认。
										</p>
										{inferences.length === 0 ? (
											<p className="muted" style={{ margin: 0 }}>
												暂无推测条目。
											</p>
										) : (
											<ul id="memory-inferences" className="memory-list">
												{inferences.map(({ id, text }) => (
													<li key={id}>
														<p className="memory-entry-body">{text}</p>
														<div className="memory-entry-actions">
															<button
																type="button"
																className="btn btn-subtle memory-confirm"
																disabled={listActionsDisabled}
																aria-label={`转为陈述：${text.slice(0, 80)}`}
																onClick={() =>
																	void runRequest("/api/memory/confirm", {
																		version: snapshot.version,
																		id,
																	})
																}
															>
																转为陈述
															</button>
															<button
																type="button"
																className="btn btn-danger memory-forget"
																disabled={listActionsDisabled}
																aria-label={`忘记：${text.slice(0, 80)}`}
																onClick={() =>
																	setPendingForget({ id, text, version: snapshot.version })
																}
															>
																忘记
															</button>
														</div>
													</li>
												))}
											</ul>
										)}
									</section>
								</>
							) : (
								<section className="card" aria-labelledby="memory-file">
									<form id="memory-form" onSubmit={handleSaveRaw}>
										<div className="editor-header">
											<h2 id="memory-file" className="card-title">
												<label htmlFor="memory-draft">MEMORY.md</label>
												{dirty && <span className="badge">未保存</span>}
											</h2>
											<div className="editor-actions">
												<button
													id="revert-memory"
													type="button"
													className="btn"
													disabled={busy || (!dirty && !hasConflict)}
													onClick={handleRevertDraft}
												>
													还原草稿
												</button>
												<button
													id="save-memory"
													type="submit"
													className="btn btn-primary"
													disabled={busy || hasConflict || !dirty}
												>
													保存
												</button>
											</div>
										</div>
										<p className="section-hint">
											请保留「## 用户陈述」和「## 推测」两个一级分组标题，两节之下可自由添加小标题。
										</p>
										<textarea
											id="memory-draft"
											rows={12}
											spellCheck={false}
											autoComplete="off"
											autoCapitalize="off"
											aria-describedby="memory-status"
											value={draft}
											readOnly={busy}
											onChange={(event) => {
												const nextValue = event.target.value;
												setDraft(nextValue);
												if (!hasConflict) {
													setStatus({
														text: nextValue !== snapshot.markdown ? "有未保存的修改。" : "",
														error: false,
													});
												}
											}}
										/>

										{latest && (
											<section
												id="memory-conflict"
												className="memory-conflict"
												aria-labelledby="latest-title"
											>
												<h3 id="latest-title">服务器上的最新版</h3>
												<pre id="latest-memory">{latest.markdown}</pre>
												<div className="conflict-actions">
													<button
														id="accept-latest-memory"
														type="button"
														className="btn"
														disabled={busy}
														onClick={handleAcceptLatest}
													>
														采用最新版（放弃草稿）
													</button>
													<button
														id="reviewed-memory"
														type="button"
														className="btn btn-subtle"
														disabled={busy}
														onClick={handleKeepDraftWithLatest}
													>
														保留草稿，按最新版基准继续保存
													</button>
												</div>
											</section>
										)}
									</form>
								</section>
							)}
						</div>

						<aside className="card" aria-labelledby="changes-title">
							<div className="card-header">
								<h2 id="changes-title" className="card-title">
									近期变更
									<span className="badge badge-muted">{snapshot.changes.length}</span>
								</h2>
							</div>
							{snapshot.forgottenAt !== null && (
								<p id="forgotten-at" className="muted" style={{ margin: "0 0 10px" }}>
									最近忘记：{dateFormat.format(snapshot.forgottenAt)}
								</p>
							)}
							{snapshot.changes.length === 0 ? (
								<p id="changes-empty" className="muted" style={{ margin: 0 }}>
									还没有变更。
								</p>
							) : (
								<ol id="memory-changes" className="memory-list">
									{snapshot.changes.map(({ at, kind, source, revision, undoEntry }) => {
										const preview =
											undoEntry !== null && undoEntry.length > 120
												? `${undoEntry.slice(0, 120)}…`
												: undoEntry;
										return (
											<li key={`${revision}-${at}`}>
												<div className="memory-change">
													<div className="memory-change-top">
														<p className="memory-change-label">
															{source ? `${changeLabels[kind]} · ${source}` : changeLabels[kind]}
														</p>
														<time className="memory-change-time" dateTime={new Date(at).toISOString()}>
															{dateFormat.format(at)}
														</time>
													</div>
													{preview !== null && <p className="memory-change-preview">{preview}</p>}
												</div>
												{preview !== null && (
													<button
														type="button"
														className="btn btn-subtle memory-undo"
														disabled={listActionsDisabled}
														aria-label={`撤销${changeLabels[kind]}：${preview}`}
														onClick={() =>
															void runRequest("/api/memory/undo", {
																version: snapshot.version,
																revision,
															})
														}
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
															<path d="m9 14-5-5 5-5" />
															<path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
														</svg>
														<span>撤销</span>
													</button>
												)}
											</li>
										);
									})}
								</ol>
							)}
						</aside>
					</div>
				)}
			</main>

			<Modal
				id="memory-dialog"
				open={Boolean(pendingForget)}
				title="忘记这条记忆？"
				titleId="confirm-title"
				descriptionId="confirm-description"
				onClose={() => setPendingForget(undefined)}
			>
				<p id="confirm-description" className="muted" style={{ margin: 0 }}>
					此操作不可撤销，并会清除变更记录中可恢复的副本。原对话不会被删除。
				</p>
				{pendingForget && (
					<p id="forget-preview" className="forget-preview">
						{pendingForget.text}
					</p>
				)}
				<div className="modal-actions">
					<button type="button" className="btn" onClick={() => setPendingForget(undefined)}>
						取消
					</button>
					<button
						id="confirm-memory"
						type="button"
						className="btn btn-danger-solid"
						disabled={busy}
						onClick={() => {
							const action = pendingForget;
							setPendingForget(undefined);
							if (action && !dirty) {
								void runRequest("/api/memory/forget", { version: action.version, id: action.id });
							}
						}}
					>
						确认忘记
					</button>
				</div>
			</Modal>

			<Modal
				id="discard-switch-dialog"
				open={pendingDiscard !== null}
				title="放弃未保存的草稿？"
				titleId="discard-switch-title"
				onClose={() => setPendingDiscard(null)}
			>
				<p className="muted" style={{ margin: 0 }}>
					{pendingDiscard?.kind === "leave"
						? "原始 MEMORY.md 中有尚未保存的修改。离开当前页面会丢弃这些草稿改动。"
						: "原始 MEMORY.md 中有尚未保存的修改。切回条目视图会丢弃这些草稿改动。"}
				</p>
				<div className="modal-actions">
					<button type="button" className="btn" onClick={() => setPendingDiscard(null)}>
						留下继续编辑
					</button>
					<button
						id="confirm-discard-switch"
						type="button"
						className="btn btn-danger-solid"
						onClick={() => {
							const action = pendingDiscard;
							if (snapshot) setDraft(snapshot.markdown);
							setLatest(undefined);
							setStatus({ text: "", error: false });
							setPendingDiscard(null);
							if (action?.kind === "leave") {
								registerLeaveGuard(null);
								action.proceed();
							} else {
								setTab("entries");
							}
						}}
					>
						{pendingDiscard?.kind === "leave" ? "放弃草稿并离开" : "放弃草稿并切换"}
					</button>
				</div>
			</Modal>
		</div>
	);
}
