import {
	type ClipboardEvent,
	type FormEvent,
	type KeyboardEvent,
	type RefObject,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { formatFileSize, normalizeClipboardFile } from "./api.ts";
import type { FileDraft, PublicModelsState, StagedFileItem, ThinkingLevel, ThreadModelSelection } from "./types.ts";

const thinkingLabels: Record<ThinkingLevel, string> = {
	off: "关闭",
	minimal: "极低",
	low: "低",
	medium: "中",
	high: "高",
	xhigh: "超高",
	max: "最大",
};

export function thinkingLabel(level: ThinkingLevel): string {
	return thinkingLabels[level];
}

type ComposerProps = {
	archived: boolean;
	showLatest: boolean;
	inputText: string;
	fileDraft: FileDraft | null;
	draftOpen: boolean;
	insertionTarget: string | null;
	activeId: string | null;
	stoppingId: string | null;
	sendDisabled: boolean;
	pickerDisabled: boolean;
	insertDisabled: boolean;
	stopDisabled: boolean;
	hasPending: boolean;
	notice: string;
	announcement: string;
	modelsState: PublicModelsState;
	modelSelection: ThreadModelSelection | undefined;
	modelBusy: boolean;
	fileInputRef: RefObject<HTMLInputElement | null>;
	onJumpLatest: () => void;
	onRestoreThread: () => void;
	onInputChange: (value: string) => void;
	onSubmit: (event?: FormEvent) => void;
	onAddFiles: (files: File[]) => void;
	onToggleDraftOpen: (open: boolean) => void;
	onRemoveDraftItem: (item: StagedFileItem) => void;
	onInsert: () => void;
	onStop: () => void;
	onSelectModel: (modelKey: string, thinkingLevel?: ThinkingLevel) => void;
};

export function Composer({
	archived,
	showLatest,
	inputText,
	fileDraft,
	draftOpen,
	insertionTarget,
	activeId,
	stoppingId,
	sendDisabled,
	pickerDisabled,
	insertDisabled,
	stopDisabled,
	hasPending,
	notice,
	announcement,
	modelsState,
	modelSelection,
	modelBusy,
	fileInputRef,
	onJumpLatest,
	onRestoreThread,
	onInputChange,
	onSubmit,
	onAddFiles,
	onToggleDraftOpen,
	onRemoveDraftItem,
	onInsert,
	onStop,
	onSelectModel,
}: ComposerProps) {
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const modelControlRef = useRef<HTMLDivElement>(null);
	const [modelMenuOpen, setModelMenuOpen] = useState(false);

	const showModelControl = modelSelection !== undefined || modelsState.models.length > 0;
	const currentModel =
		modelsState.models.find((item) => item.modelKey === modelSelection?.effectiveModelKey) ??
		modelsState.models.find((item) => item.isDefault) ??
		modelsState.models[0];
	const effectiveThinking = modelSelection?.effectiveThinkingLevel ?? currentModel?.defaultThinkingLevel ?? "off";
	const canOpenModelMenu =
		Boolean(currentModel) && (modelsState.models.length > 1 || Boolean(currentModel?.reasoning));
	const modelSummary = !currentModel
		? "暂无可用模型"
		: currentModel.reasoning && effectiveThinking !== "off"
			? `${currentModel.displayName} · ${thinkingLabel(effectiveThinking)}`
			: currentModel.displayName;

	useEffect(() => {
		if (!modelMenuOpen) return;
		const onPointerDown = (event: PointerEvent) => {
			if (modelControlRef.current && !modelControlRef.current.contains(event.target as Node)) {
				setModelMenuOpen(false);
			}
		};
		const onKeyDown = (event: globalThis.KeyboardEvent) => {
			if (event.key === "Escape") {
				event.stopPropagation();
				setModelMenuOpen(false);
			}
		};
		document.addEventListener("pointerdown", onPointerDown);
		document.addEventListener("keydown", onKeyDown, true);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown, true);
		};
	}, [modelMenuOpen]);

	useEffect(() => {
		if (!canOpenModelMenu || archived) setModelMenuOpen(false);
	}, [canOpenModelMenu, archived]);

	// Fallback auto-grow for browsers without CSS field-sizing: content.
	useLayoutEffect(() => {
		const el = textareaRef.current;
		if (!el || CSS.supports("field-sizing", "content")) return;
		el.style.height = inputText ? "auto" : "";
		if (!inputText) return;
		const maxHeight = Math.max(44, Math.min(110, Math.round(window.innerHeight * 0.25)));
		el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
	}, [inputText]);

	function handleTextareaKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
		if (event.key !== "Enter" || event.shiftKey) return;
		if (event.nativeEvent.isComposing || event.keyCode === 229) return;
		// Desktop fine-pointer devices submit on Enter; touch devices keep newline.
		if (!matchMedia("(hover: hover) and (pointer: fine)").matches) return;
		event.preventDefault();
		onSubmit();
	}

	function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
		if (pickerDisabled) return;
		const items = event.clipboardData?.items;
		if (!items) return;
		const files: File[] = [];
		for (const item of items) {
			if (item.kind !== "file") continue;
			const file = item.getAsFile();
			if (file) files.push(normalizeClipboardFile(file));
		}
		if (files.length === 0) return;
		const hasText = Boolean(event.clipboardData.getData("text/plain"));
		if (!hasText) event.preventDefault();
		onAddFiles(files);
	}

	return (
		<footer className="footer">
			<div className="footer-inner">
				<button type="button" id="latest" className="latest" hidden={!showLatest} onClick={onJumpLatest}>
					回到最新消息
				</button>

				<div id="archived-state" hidden={!archived}>
					<span>已归档 · 仅查看</span>
					{showModelControl && currentModel && <span className="model-badge">{modelSummary}</span>}
					<button type="button" id="restore-thread" className="btn btn-subtle" onClick={onRestoreThread}>
						恢复旁聊
					</button>
				</div>

				<form
					id="composer"
					hidden={archived}
					data-stacked={showModelControl || insertionTarget !== null || Boolean(activeId) ? "true" : undefined}
					onSubmit={onSubmit}
				>
					<label className="sr-only" htmlFor="message">
						消息
					</label>
					<textarea
						ref={textareaRef}
						id="message"
						rows={1}
						placeholder="发消息给助理"
						maxLength={20_000}
						value={inputText}
						onChange={(event) => onInputChange(event.target.value)}
						onKeyDown={handleTextareaKeyDown}
						onPaste={handlePaste}
					/>
					<input
						ref={fileInputRef}
						id="attachment-input"
						type="file"
						multiple
						accept=".png,.jpg,.jpeg,.webp,.pdf,.docx,.xlsx,.pptx,.md"
						hidden
						onChange={(event) => {
							const picked = event.target.files;
							if (!picked || picked.length === 0) return;
							onAddFiles(Array.from(picked));
							event.target.value = "";
						}}
					/>

					<details
						id="attachment-draft"
						className="attachment-list attachment-draft"
						open={draftOpen}
						hidden={!fileDraft || fileDraft.items.length === 0}
						onToggle={(event) => onToggleDraftOpen(event.currentTarget.open)}
					>
						<summary id="attachment-draft-title">{fileDraft?.items.length ?? 0} 个待发送附件</summary>
						<ul id="attachment-draft-files">
							{(fileDraft?.items ?? []).map((item) => (
								<li key={item.id} className="attachment-row">
									<div className="attachment-info">
										<span className="attachment-name">{item.file.name}</span>
										<span className={item.error ? "notice" : "attachment-meta"}>
											{item.error ??
												(item.state === "uploading"
													? "上传中"
													: item.state === "uploaded"
														? "待发送"
														: formatFileSize(item.file.size))}
										</span>
									</div>
									<button
										type="button"
										className="attachment-command"
										aria-label={`移除 ${item.file.name}`}
										disabled={Boolean(fileDraft?.sending) || hasPending}
										onClick={() => onRemoveDraftItem(item)}
									>
										移除
									</button>
								</li>
							))}
						</ul>
					</details>

					<div className="actions">
						<div className="actions-left">
							<button
								id="attachment-picker"
								type="button"
								className="attachment-picker"
								aria-label="添加附件"
								title="添加附件"
								disabled={pickerDisabled}
								onClick={() => fileInputRef.current?.click()}
							>
								<svg
									aria-hidden="true"
									viewBox="0 0 24 24"
									fill="none"
									stroke="currentColor"
									strokeWidth="1.75"
									strokeLinecap="round"
									strokeLinejoin="round"
								>
									<path d="m21.4 11.6-8.9 8.9a5.7 5.7 0 0 1-8-8l9.6-9.6a3.8 3.8 0 0 1 5.4 5.4L9.8 18a1.9 1.9 0 0 1-2.7-2.7l8.9-8.9" />
								</svg>
							</button>

							{showModelControl && (
								<div ref={modelControlRef} className="model-control">
									{canOpenModelMenu ? (
										<button
											id="model-selector-btn"
											type="button"
											className="model-trigger"
											aria-haspopup="dialog"
											aria-expanded={modelMenuOpen}
											disabled={modelBusy}
											onClick={() => setModelMenuOpen((prev) => !prev)}
										>
											<span className="model-trigger-label">{modelSummary}</span>
											<svg
												aria-hidden="true"
												viewBox="0 0 24 24"
												fill="none"
												stroke="currentColor"
												strokeWidth="1.8"
												strokeLinecap="round"
												strokeLinejoin="round"
											>
												<path d="m6 9 6 6 6-6" />
											</svg>
										</button>
									) : (
										<span
											id="model-selector-badge"
											className={currentModel ? "model-badge" : "model-badge model-badge-empty"}
										>
											{modelSummary}
										</span>
									)}

									{modelMenuOpen && currentModel && (
										<div
											id="model-popover"
											className="model-popover"
											role="dialog"
											aria-label="模型与思考强度"
										>
											<div className="model-popover-section">
												<div className="model-popover-heading">模型</div>
												<ul className="model-option-list">
													{modelsState.models.map((item) => {
														const selected = item.modelKey === currentModel.modelKey;
														return (
															<li key={item.modelKey}>
																<button
																	type="button"
																	className="model-option-btn"
																	aria-pressed={selected}
																	disabled={modelBusy || modelsState.models.length === 1}
																	onClick={() => {
																		if (!selected) onSelectModel(item.modelKey);
																	}}
																>
																	<span className="model-option-name">{item.displayName}</span>
																	<span className="model-option-meta">
																		{item.supportsImages ? "支持图片" : "仅文本"}
																	</span>
																</button>
															</li>
														);
													})}
												</ul>
											</div>

											{currentModel.reasoning && (
												<div className="model-popover-section">
													<div className="model-popover-heading">思考强度</div>
													<div className="thinking-pill-grid">
														{currentModel.supportedThinkingLevels.map((level) => (
															<button
																key={level}
																type="button"
																className="thinking-pill"
																data-thinking-level={level}
																aria-pressed={level === effectiveThinking}
																disabled={modelBusy}
																onClick={() => onSelectModel(currentModel.modelKey, level)}
															>
																{thinkingLabel(level)}
															</button>
														))}
													</div>
												</div>
											)}
										</div>
									)}
								</div>
							)}
						</div>

						<button
							type="button"
							id="insert"
							className="btn btn-subtle"
							hidden={insertionTarget === null}
							disabled={insertDisabled}
							onClick={onInsert}
						>
							插入当前回复
						</button>

						<button
							type="button"
							id="stop"
							className="stop"
							hidden={!activeId}
							disabled={stopDisabled}
							onClick={onStop}
						>
							<svg
								aria-hidden="true"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								strokeWidth="2"
								strokeLinecap="round"
								strokeLinejoin="round"
							>
								<rect x="6" y="6" width="12" height="12" rx="1" />
							</svg>
							<span>{activeId && stoppingId === activeId ? "正在停止" : "停止回复"}</span>
						</button>

						<button
							type="submit"
							id="send"
							className="send"
							aria-label="发送消息"
							title="发送消息"
							disabled={sendDisabled}
						>
							<svg
								aria-hidden="true"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								strokeWidth="2"
								strokeLinecap="round"
								strokeLinejoin="round"
							>
								<path d="M12 19V5m-7 7 7-7 7 7" />
							</svg>
						</button>
					</div>
				</form>

				<output id="notice" className="notice" hidden={!notice}>
					{notice}
				</output>
				<output id="announcement" className="sr-only">
					{announcement}
				</output>
			</div>
		</footer>
	);
}
