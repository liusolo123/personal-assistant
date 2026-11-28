import { memo, type RefObject, useState } from "react";
import {
	attachmentUrl,
	formatDuration,
	formatFileSize,
	formatProposalRule,
	outputUrl,
	statusLabels,
	timeFormat,
} from "./api.ts";
import { MarkdownBlock } from "./MarkdownBlock.tsx";
import type {
	ChatRequest,
	HistoryAttachment,
	InsertionItem,
	OutputFileItem,
	PendingSubmission,
	PersonaDraft,
	ThreadRow,
	TrackerProposal,
} from "./types.ts";

type MessageListProps = {
	historyRef?: RefObject<HTMLDivElement | null>;
	currentId: string;
	ready: boolean;
	online: boolean;
	archived: boolean;
	assistantName: string;
	defaultAssistantName: string;
	personaPresets: { id: string; label: string }[];
	requests: ChatRequest[];
	hasMore: boolean;
	oldestSeq: number | null;
	loadingOlder: boolean;
	olderError: string;
	liveDraft: { requestId: string; text: string } | null;
	liveActivity: { requestId: string; label: string } | null;
	insertionTarget: string | null;
	stoppingId: string | null;
	insertingId: string | null;
	pending: PendingSubmission | null;
	submitting: boolean;
	resendingId: string | null;
	copiedKey: string | null;
	threadLinksByRequest: ReadonlyMap<string, ThreadRow>;
	proposals: Readonly<Record<string, TrackerProposal>>;
	personaDrafts: PersonaDraft[];
	onLoadOlder: () => void;
	onDeleteAttachmentClick: (file: HistoryAttachment, summary: HTMLElement | null) => void;
	onPreviewOutput: (file: OutputFileItem) => void;
	onDeleteOutputClick: (file: OutputFileItem, trigger: HTMLElement | null) => void;
	onCopyText: (key: string, text: string) => void;
	onInsertQueued: (req: ChatRequest) => void;
	onResendClick: (req: ChatRequest) => void;
	onSwitchThread: (id: string, title?: string) => void;
	onConfirmThreadLink: (link: ThreadRow) => Promise<void>;
	onDecideProposal: (proposal: TrackerProposal, decision: "accept" | "decline") => Promise<void>;
	onConfirmPersonaDraft: (draft: PersonaDraft) => Promise<void>;
	onRetryPending: (pending: PendingSubmission) => void;
};

export function MessageList({
	historyRef,
	currentId,
	ready,
	online,
	archived,
	assistantName,
	defaultAssistantName,
	personaPresets,
	requests,
	hasMore,
	oldestSeq,
	loadingOlder,
	olderError,
	liveDraft,
	liveActivity,
	insertionTarget,
	stoppingId,
	insertingId,
	pending,
	submitting,
	resendingId,
	copiedKey,
	threadLinksByRequest,
	proposals,
	personaDrafts,
	onLoadOlder,
	onDeleteAttachmentClick,
	onPreviewOutput,
	onDeleteOutputClick,
	onCopyText,
	onInsertQueued,
	onResendClick,
	onSwitchThread,
	onConfirmThreadLink,
	onDecideProposal,
	onConfirmPersonaDraft,
	onRetryPending,
}: MessageListProps) {
	const isEmpty = ready && requests.length === 0 && !pending;
	return (
		<div ref={historyRef} className="history" data-empty={isEmpty ? "true" : undefined}>
			{hasMore && (
				<div className="history-more">
					<button
						type="button"
						id="load-older"
						className="btn btn-subtle"
						disabled={loadingOlder || oldestSeq === null}
						onClick={onLoadOlder}
					>
						{loadingOlder ? "正在加载…" : "加载更早消息"}
					</button>
					{olderError && <output className="notice">{olderError}</output>}
				</div>
			)}
			<div id="empty" className="empty" hidden={!isEmpty}>
				<h2>开始对话</h2>
				<p>随时发消息、粘贴截图或拖拽文档，记录运动与想法。</p>
			</div>

			<ol id="messages" className="messages" aria-label="对话历史">
				{requests.map((req) => {
					const draftText =
						liveDraft && liveDraft.requestId === req.requestId && req.status === "running"
							? liveDraft.text
							: null;
					const activityLabel =
						liveActivity && liveActivity.requestId === req.requestId && req.status === "running"
							? liveActivity.label
							: null;
					return (
						<TurnItem
							key={req.requestId}
							currentId={currentId}
							assistantName={assistantName}
							defaultAssistantName={defaultAssistantName}
							personaPresets={personaPresets}
							req={req}
							draftText={draftText}
							activityLabel={activityLabel}
							ready={ready}
							online={online}
							archived={archived}
							canSteer={insertionTarget !== null && stoppingId !== insertionTarget}
							insertingId={insertingId}
							hasPending={Boolean(pending)}
							resendingId={resendingId}
							copiedKey={copiedKey}
							threadLink={threadLinksByRequest.get(req.requestId)}
							proposal={req.status === "completed" ? proposals[req.requestId] : undefined}
							personaDraft={personaDrafts.find(
								(draft) => draft.requestId === req.requestId && draft.threadId === currentId,
							)}
							onDeleteAttachmentClick={onDeleteAttachmentClick}
							onPreviewOutput={onPreviewOutput}
							onDeleteOutputClick={onDeleteOutputClick}
							onCopyText={onCopyText}
							onInsertQueued={onInsertQueued}
							onResendClick={onResendClick}
							onSwitchThread={onSwitchThread}
							onConfirmThreadLink={onConfirmThreadLink}
							onDecideProposal={onDecideProposal}
							onConfirmPersonaDraft={onConfirmPersonaDraft}
						/>
					);
				})}

				{pending && !archived && (
					<li className="turn">
						<div className="user">
							<p className="meta">
								<time dateTime={new Date(pending.receivedAt).toISOString()}>
									{timeFormat.format(new Date(pending.receivedAt))}
								</time>
								<span className="state" data-status={submitting ? "sending" : "unconfirmed"}>
									{statusLabels[submitting ? "sending" : "unconfirmed"]}
								</span>
							</p>
							{pending.text && <p className="copy">{pending.text}</p>}
							{pending.attachmentCount ? (
								<div className="turn-attachments">{pending.attachmentCount} 个附件</div>
							) : null}
							<button
								type="button"
								className="btn btn-subtle retry"
								hidden={submitting}
								onClick={() => onRetryPending(pending)}
							>
								重试发送
							</button>
						</div>
					</li>
				)}
			</ol>
		</div>
	);
}

type TurnItemProps = {
	currentId: string;
	assistantName: string;
	defaultAssistantName: string;
	personaPresets: { id: string; label: string }[];
	req: ChatRequest;
	draftText: string | null;
	activityLabel: string | null;
	ready: boolean;
	online: boolean;
	archived: boolean;
	canSteer: boolean;
	insertingId: string | null;
	hasPending: boolean;
	resendingId: string | null;
	copiedKey: string | null;
	threadLink: ThreadRow | undefined;
	proposal: TrackerProposal | undefined;
	personaDraft: PersonaDraft | undefined;
	onDeleteAttachmentClick: (file: HistoryAttachment, summary: HTMLElement | null) => void;
	onPreviewOutput: (file: OutputFileItem) => void;
	onDeleteOutputClick: (file: OutputFileItem, trigger: HTMLElement | null) => void;
	onCopyText: (key: string, text: string) => void;
	onInsertQueued: (req: ChatRequest) => void;
	onResendClick: (req: ChatRequest) => void;
	onSwitchThread: (id: string, title?: string) => void;
	onConfirmThreadLink: (link: ThreadRow) => Promise<void>;
	onDecideProposal: (proposal: TrackerProposal, decision: "accept" | "decline") => Promise<void>;
	onConfirmPersonaDraft: (draft: PersonaDraft) => Promise<void>;
};

const TurnItem = memo(function TurnItem({
	currentId,
	assistantName,
	defaultAssistantName,
	personaPresets,
	req,
	draftText,
	activityLabel,
	ready,
	online,
	archived,
	canSteer,
	insertingId,
	hasPending,
	resendingId,
	copiedKey,
	threadLink,
	proposal,
	personaDraft,
	onDeleteAttachmentClick,
	onPreviewOutput,
	onDeleteOutputClick,
	onCopyText,
	onInsertQueued,
	onResendClick,
	onSwitchThread,
	onConfirmThreadLink,
	onDecideProposal,
	onConfirmPersonaDraft,
}: TurnItemProps) {
	const insertions = req.insertions ?? [];
	const outputs = req.outputs ?? [];
	const hasTextOrInsertions = req.replies.some((r) => Boolean(r.text)) || Boolean(draftText) || insertions.length > 0;
	const showActivity = req.status === "running" && (Boolean(activityLabel) || !hasTextOrInsertions);
	const hasReplyContent = hasTextOrInsertions || showActivity || outputs.length > 0;
	const fullReplyText = req.replies
		.map((r) => r.text)
		.filter(Boolean)
		.join("\n\n");
	const resendable = req.status === "failed" || req.status === "interrupted";
	const hasAttachments = Boolean(req.attachments && req.attachments.length > 0);
	const hasDeletedAttachment = Boolean(req.attachments?.some((file) => file.deleted));
	const userText = req.user.text ?? "";
	const hasText = Boolean(userText.trim());
	const isProactive = Boolean(req.proactive);
	const isOnboarding = req.displayKind === "persona_onboarding";
	// The onboarding guide is written by the assistant without a user message, like a proactive report.
	const isAssistantNotice = isProactive || isOnboarding;
	const canResend =
		!isAssistantNotice && resendable && !archived && (hasDeletedAttachment ? hasText : hasText || hasAttachments);
	const showInsertQueued =
		!isAssistantNotice && req.status === "queued" && !archived && canSteer && hasText && !hasAttachments;
	const insertQueuedDisabled = !ready || !online || insertingId !== null || hasPending;
	const userCopyKey = `user:${req.requestId}`;
	const replyCopyKey = `reply:${req.requestId}`;
	const userCopied = copiedKey === userCopyKey;
	const replyCopied = copiedKey === replyCopyKey;
	const proactiveBadge = req.proactive
		? req.proactive.kind === "manual_test_run"
			? `手动试跑 · ${req.proactive.jobTitle}`
			: req.proactive.kind === "direct_reminder"
				? `定时提醒 · ${req.proactive.jobTitle}`
				: req.proactive.kind === "scheduled_failure"
					? `任务失败 · ${req.proactive.jobTitle}`
					: `定时任务 · ${req.proactive.jobTitle}`
		: null;

	return (
		<li className="turn" data-proactive={isProactive ? "true" : undefined} data-display-kind={req.displayKind}>
			{!isAssistantNotice && (
				<div className="user">
					<p className="meta">
						<time dateTime={new Date(req.receivedAt).toISOString()}>
							{timeFormat.format(new Date(req.receivedAt))}
						</time>
						<span className="state" data-status={req.status}>
							{statusLabels[req.status]}
						</span>
					</p>
					{userText && <p className="copy">{userText}</p>}
					{req.attachments && req.attachments.length > 0 && (
						<div className="turn-attachments">
							<details className="attachment-list" open={req.attachments.length === 1}>
								<summary>{req.attachments.length} 个附件</summary>
								<ul>
									{req.attachments.map((file) => {
										const url = attachmentUrl(currentId, file.id);
										return (
											<li key={file.id} className="attachment-entry">
												{!file.deleted && ["png", "jpeg", "webp"].includes(file.format) && (
													<a
														className="attachment-preview"
														href={url}
														target="_blank"
														rel="noopener noreferrer"
													>
														<img src={url} alt={`预览 ${file.name}`} loading="lazy" />
													</a>
												)}
												<div className="attachment-row">
													<div className="attachment-info">
														<span className="attachment-name">{file.name}</span>
														<span className="attachment-meta">
															{file.deleted ? "附件已删除" : formatFileSize(file.size)}
														</span>
													</div>
													{!file.deleted && (
														<>
															<a
																className="attachment-command"
																href={url}
																download={file.name}
																aria-label={`下载 ${file.name}`}
															>
																下载
															</a>
															<button
																type="button"
																className="attachment-command"
																aria-label={`删除 ${file.name}`}
																onClick={(event) => {
																	const summary =
																		event.currentTarget
																			.closest(".attachment-list")
																			?.querySelector<HTMLElement>("summary") ?? null;
																	onDeleteAttachmentClick(file, summary);
																}}
															>
																删除
															</button>
														</>
													)}
												</div>
											</li>
										);
									})}
								</ul>
							</details>
						</div>
					)}
					{(showInsertQueued || hasText) && (
						<div className="user-actions">
							{showInsertQueued && (
								<button
									type="button"
									className="user-action-btn is-insert"
									data-action="insert-queued"
									aria-label="插入当前回复"
									title="将这条排队消息插入当前回复"
									disabled={insertQueuedDisabled}
									onClick={() => onInsertQueued(req)}
								>
									<InsertIcon />
									<span>{insertingId === req.requestId ? "插入中…" : "插入"}</span>
								</button>
							)}
							{hasText && (
								<button
									type="button"
									className={userCopied ? "user-action-btn is-copied" : "user-action-btn"}
									data-action="copy-user"
									aria-label="复制这条用户消息"
									title="复制消息"
									onClick={() => onCopyText(userCopyKey, userText)}
								>
									{userCopied ? <CheckIcon /> : <CopyIcon />}
									<span>{userCopied ? "已复制" : "复制"}</span>
								</button>
							)}
						</div>
					)}
				</div>
			)}

			<div className="reply" hidden={!hasReplyContent}>
				<div className="reply-head">
					<p className="meta">
						{assistantName || "助理"}
						{proactiveBadge && (
							<>
								{" "}
								<span className="proactive-badge" data-kind={req.proactive?.kind}>
									{proactiveBadge}
								</span>{" "}
								<time dateTime={new Date(req.receivedAt).toISOString()}>
									{timeFormat.format(new Date(req.receivedAt))}
								</time>
							</>
						)}
					</p>
				</div>
				<div className="reply-text">
					{Array.from({ length: req.replies.length + 1 }, (_, index) => {
						const beforeInsertions = insertions.filter((item) => item.afterReplies === index);
						const replyPart = req.replies[index];
						return (
							<div key={`slot-${req.requestId}-${index}`}>
								{beforeInsertions.map((item, insIdx) => {
									const insKey = `ins:${item.insertId ?? `${req.requestId}-${index}-${insIdx}`}`;
									return (
										<InsertionBubble
											key={insKey}
											item={item}
											copied={copiedKey === insKey}
											onCopy={() => onCopyText(insKey, item.text)}
										/>
									);
								})}
								{replyPart?.text && <MarkdownBlock text={replyPart.text} />}
							</div>
						);
					})}
					{draftText && <MarkdownBlock text={draftText} />}
					{insertions
						.filter((item) => item.afterReplies === null)
						.map((item, insIdx) => {
							const insKey = `ins:${item.insertId ?? `${req.requestId}-tail-${insIdx}`}`;
							return (
								<InsertionBubble
									key={insKey}
									item={item}
									copied={copiedKey === insKey}
									onCopy={() => onCopyText(insKey, item.text)}
								/>
							);
						})}
				</div>
				{outputs.length > 0 && (
					<ul className="turn-outputs" aria-label="产出文件">
						{outputs.map((file) => {
							const downloadHref = outputUrl(currentId, file.id);
							return (
								<li key={file.id} className="output-entry" data-deleted={file.deleted ? "true" : undefined}>
									<span className="output-badge" data-format={file.format}>
										{file.format.toUpperCase()}
									</span>
									<div className="output-info">
										<span className="output-name">{file.name}</span>
										<span className="output-meta">
											{file.deleted ? "文件已删除" : formatFileSize(file.size)}
										</span>
									</div>
									{!file.deleted && (
										<div className="output-actions">
											{file.format === "html" && (
												<button
													type="button"
													className="output-command"
													aria-label={`预览 ${file.name}`}
													onClick={() => onPreviewOutput(file)}
												>
													预览
												</button>
											)}
											<a
												className="output-command"
												href={downloadHref}
												download={file.name}
												aria-label={`下载 ${file.name}`}
											>
												下载
											</a>
											{!archived && (
												<button
													type="button"
													className="output-command output-command-danger"
													aria-label={`删除 ${file.name}`}
													onClick={(event) => onDeleteOutputClick(file, event.currentTarget)}
												>
													删除
												</button>
											)}
										</div>
									)}
								</li>
							);
						})}
					</ul>
				)}
				{showActivity && (
					<output className="reply-activity" aria-live="polite">
						<span className="reply-activity-dot" aria-hidden="true" />
						<span>{activityLabel ? `${activityLabel}…` : "正在思考…"}</span>
					</output>
				)}
				{req.status === "completed" && (fullReplyText || req.modelName || req.durationMs !== undefined) && (
					<div className="reply-footer">
						{fullReplyText && (
							<button
								type="button"
								className={replyCopied ? "copy-btn is-copied" : "copy-btn"}
								aria-label="复制这条助理回复"
								title="复制回复"
								onClick={() => onCopyText(replyCopyKey, fullReplyText)}
							>
								{replyCopied ? <CheckIcon /> : <CopyIcon />}
								<span>{replyCopied ? "已复制" : "复制"}</span>
							</button>
						)}
						{(req.modelName || req.durationMs !== undefined) && (
							<div className="reply-meta">
								{req.modelName && (
									<span className="reply-model" title={req.modelName}>
										{req.modelName}
									</span>
								)}
								{req.durationMs !== undefined && (
									<span className="reply-duration">{formatDuration(req.durationMs)}</span>
								)}
							</div>
						)}
					</div>
				)}
			</div>

			{resendable && (req.errorSummary || canResend || (hasDeletedAttachment && !hasText)) && (
				<div className="turn-issue" data-status={req.status}>
					<p className="turn-issue-text">
						{req.errorSummary ?? (req.status === "failed" ? "回复失败。" : "回复已中断。")}
						{hasDeletedAttachment && !hasText ? " 附件原件已删除，无法重新发送。" : ""}
					</p>
					{canResend && (
						<button
							type="button"
							className="btn btn-subtle resend-btn"
							disabled={!ready || hasPending || Boolean(resendingId)}
							onClick={() => onResendClick(req)}
						>
							{resendingId === req.requestId ? "正在发送…" : hasDeletedAttachment ? "仅重发文字" : "重新发送"}
						</button>
					)}
				</div>
			)}

			{threadLink && (
				<ThreadLinkCard
					link={threadLink}
					onOpen={() => onSwitchThread(threadLink.id, threadLink.title)}
					onConfirm={() => onConfirmThreadLink(threadLink)}
				/>
			)}

			{proposal && (
				<ProposalCard proposal={proposal} onDecide={(decision) => onDecideProposal(proposal, decision)} />
			)}

			{personaDraft && (
				<PersonaDraftCard
					draft={personaDraft}
					defaultAssistantName={defaultAssistantName}
					presets={personaPresets}
					onConfirm={onConfirmPersonaDraft}
				/>
			)}
		</li>
	);
});

function CopyIcon() {
	return (
		<svg
			aria-hidden="true"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.8"
			strokeLinecap="round"
			strokeLinejoin="round"
		>
			<rect x="9" y="9" width="13" height="13" rx="2" />
			<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
		</svg>
	);
}

function CheckIcon() {
	return (
		<svg
			aria-hidden="true"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="2"
			strokeLinecap="round"
			strokeLinejoin="round"
		>
			<path d="M20 6 9 17l-5-5" />
		</svg>
	);
}

function InsertIcon() {
	return (
		<svg
			aria-hidden="true"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.9"
			strokeLinecap="round"
			strokeLinejoin="round"
		>
			<path d="M9 14 4 9l5-5" />
			<path d="M20 20v-7a4 4 0 0 0-4-4H4" />
		</svg>
	);
}

function InsertionBubble({ item, copied, onCopy }: { item: InsertionItem; copied: boolean; onCopy: () => void }) {
	const label = item.status === "delivered" ? "已插入" : item.status === "pending" ? "等待插入" : "插入已中断";
	return (
		<div className="insertion">
			<p className="meta" data-status={item.status}>
				{label}
			</p>
			<p className="copy">{item.text}</p>
			{item.text.trim() && (
				<div className="user-actions">
					<button
						type="button"
						className={copied ? "user-action-btn is-copied" : "user-action-btn"}
						data-action="copy-insertion"
						aria-label="复制这条插入消息"
						title="复制消息"
						onClick={onCopy}
					>
						{copied ? <CheckIcon /> : <CopyIcon />}
						<span>{copied ? "已复制" : "复制"}</span>
					</button>
				</div>
			)}
		</div>
	);
}

function ThreadLinkCard({
	link,
	onOpen,
	onConfirm,
}: {
	link: ThreadRow;
	onOpen: () => void;
	onConfirm: () => Promise<void>;
}) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const proposed = link.state === "proposed";

	return (
		<div className="thread-link">
			<span>{`${proposed ? "建议 · " : ""}${link.title}`}</span>
			<button
				type="button"
				className="btn btn-subtle"
				disabled={busy}
				onClick={() => {
					if (!proposed) {
						onOpen();
						return;
					}
					setBusy(true);
					setError("");
					void onConfirm()
						.catch((err) => setError(err instanceof Error ? err.message : "操作失败，请重试。"))
						.finally(() => setBusy(false));
				}}
			>
				{proposed ? "确认新建" : "打开旁聊"}
			</button>
			{error && (
				<output className="notice" style={{ margin: 0 }}>
					{error}
				</output>
			)}
		</div>
	);
}

function ProposalCard({
	proposal,
	onDecide,
}: {
	proposal: TrackerProposal;
	onDecide: (decision: "accept" | "decline") => Promise<void>;
}) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const question = `${proposal.trackerId ? "修改" : "新增"}追踪项「${proposal.name}」：${formatProposalRule(proposal)}`;
	const resolvedLabel =
		proposal.state === "accepted"
			? "已应用"
			: proposal.state === "declined"
				? "未应用"
				: proposal.state === "stale"
					? "规则已变更，建议未应用"
					: "";

	return (
		<div className="thread-link">
			<span>{`${proposal.state === "pending" ? "建议 · " : ""}${question}`}</span>
			{proposal.state === "pending" ? (
				<>
					{(
						[
							["是", "accept"],
							["否", "decline"],
						] as const
					).map(([label, decision]) => (
						<button
							key={decision}
							type="button"
							className={decision === "accept" ? "btn btn-primary" : "btn"}
							disabled={busy}
							aria-label={`${label}，${decision === "accept" ? "应用" : "不应用"}建议：${question}`}
							onClick={() => {
								setBusy(true);
								setError("");
								void onDecide(decision)
									.catch((err) => setError(err instanceof Error ? err.message : "操作失败，请重试。"))
									.finally(() => setBusy(false));
							}}
						>
							{label}
						</button>
					))}
					{error && (
						<output className="notice" style={{ margin: 0 }}>
							{error}
						</output>
					)}
				</>
			) : (
				<output className="badge badge-muted">{resolvedLabel}</output>
			)}
		</div>
	);
}

function PersonaDraftCard({
	draft,
	defaultAssistantName,
	presets,
	onConfirm,
}: {
	draft: PersonaDraft;
	defaultAssistantName: string;
	presets: { id: string; label: string }[];
	onConfirm: (draft: PersonaDraft) => Promise<void>;
}) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const pending = draft.status === "pending";
	const resolvedLabel =
		draft.status === "confirmed"
			? "已保存"
			: draft.status === "cancelled"
				? "已取消"
				: draft.reason === "manual_save"
					? "已由手动设置覆盖"
					: "已被新的草案取代";
	const { fields } = draft;
	const presetLabels = new Map(presets.map(({ id, label }) => [id, label]));
	const presetText = fields.stylePresets.map((id) => presetLabels.get(id) ?? id).join("、");
	const styleText = [presetText, fields.styleNotes].filter(Boolean).join("；");
	const allEmpty = !fields.userAddress && !fields.assistantName && !styleText && !fields.basePersona;
	const previews = [
		{ key: "userAddress", label: "对你的称呼", value: fields.userAddress || "未设置" },
		{
			key: "assistantName",
			label: "助理的称呼",
			value: fields.assistantName || `${defaultAssistantName}（默认）`,
		},
		{ key: "style", label: "回复风格", value: styleText || "沿用默认" },
		{ key: "basePersona", label: "基础角色设定", value: fields.basePersona || "沿用默认" },
	];

	return (
		<div className="persona-draft" data-status={draft.status}>
			<p className="persona-draft-title">角色设定草案</p>
			{draft.keepDefault || allEmpty ? (
				<p className="persona-draft-default">沿用默认 {defaultAssistantName} 设定</p>
			) : (
				<dl className="persona-draft-previews">
					{previews.map(({ key, label, value }) => (
						<div key={key}>
							<dt>{label}</dt>
							<dd>{value}</dd>
						</div>
					))}
				</dl>
			)}
			{pending ? (
				<>
					<button
						type="button"
						className="btn btn-primary persona-draft-confirm"
						disabled={busy}
						onClick={() => {
							setBusy(true);
							setError("");
							void onConfirm(draft)
								.catch((err) => setError(err instanceof Error ? err.message : "确认失败，请重试。"))
								.finally(() => setBusy(false));
						}}
					>
						{busy ? "正在保存…" : "确认保存"}
					</button>
					{error && (
						<output className="notice" style={{ margin: 0 }}>
							{error}
						</output>
					)}
				</>
			) : (
				<output className="badge badge-muted">{resolvedLabel}</output>
			)}
		</div>
	);
}
