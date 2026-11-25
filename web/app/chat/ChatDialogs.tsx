import type { FormEvent, RefObject } from "react";
import { Modal } from "../shared/Modal.tsx";
import type { HistoryAttachment } from "./types.ts";

export type ThreadDialogState = {
	action: "create" | "continue" | "rename";
	title: string;
} | null;

export type DeleteTargetState = {
	threadId: string;
	file: HistoryAttachment;
} | null;

export type ResendTargetState = {
	requestId: string;
	includeAttachments: boolean;
	hasDeletedAttachment: boolean;
	mayHaveSideEffects: boolean;
} | null;

type ChatDialogsProps = {
	threadDialog: ThreadDialogState;
	threadNameRef: RefObject<HTMLInputElement | null>;
	threadNameInput: string;
	dialogNotice: string;
	dialogBusy: boolean;
	onThreadNameChange: (value: string) => void;
	onCloseThreadDialog: () => void;
	onSubmitThreadDialog: (event: FormEvent) => void;
	deleteTarget: DeleteTargetState;
	deleteError: string;
	deleteBusy: boolean;
	onCloseDeleteDialog: () => void;
	onConfirmDeleteAttachment: (event: FormEvent) => void;
	resendTarget: ResendTargetState;
	resendError: string;
	resendingId: string | null;
	onCloseResendDialog: () => void;
	onConfirmResend: (requestId: string, includeAttachments: boolean) => void;
};

export function ChatDialogs({
	threadDialog,
	threadNameRef,
	threadNameInput,
	dialogNotice,
	dialogBusy,
	onThreadNameChange,
	onCloseThreadDialog,
	onSubmitThreadDialog,
	deleteTarget,
	deleteError,
	deleteBusy,
	onCloseDeleteDialog,
	onConfirmDeleteAttachment,
	resendTarget,
	resendError,
	resendingId,
	onCloseResendDialog,
	onConfirmResend,
}: ChatDialogsProps) {
	return (
		<>
			<Modal
				id="thread-dialog"
				open={Boolean(threadDialog)}
				title={threadDialog?.title ?? "旁聊"}
				titleId="dialog-title"
				onClose={onCloseThreadDialog}
			>
				<form id="thread-form" className="modal-body" onSubmit={onSubmitThreadDialog}>
					<div className="field">
						<label htmlFor="thread-name">旁聊名称</label>
						<input
							ref={threadNameRef}
							id="thread-name"
							type="text"
							maxLength={60}
							required
							value={threadNameInput}
							onChange={(event) => onThreadNameChange(event.target.value)}
						/>
					</div>
					<output id="dialog-notice" className="notice" hidden={!dialogNotice}>
						{dialogNotice}
					</output>
					<div className="modal-actions">
						<button
							type="button"
							id="cancel-dialog"
							className="btn"
							disabled={dialogBusy}
							onClick={onCloseThreadDialog}
						>
							取消
						</button>
						<button type="submit" id="submit-dialog" className="btn btn-primary" disabled={dialogBusy}>
							确定
						</button>
					</div>
				</form>
			</Modal>

			<Modal
				id="attachment-dialog"
				open={Boolean(deleteTarget)}
				title="删除附件原件？"
				titleId="attachment-dialog-title"
				onClose={onCloseDeleteDialog}
			>
				<form id="attachment-delete-form" className="modal-body" onSubmit={onConfirmDeleteAttachment}>
					<p id="attachment-delete-name" className="attachment-name" style={{ margin: 0, fontWeight: 600 }}>
						{deleteTarget?.file.name ?? ""}
					</p>
					<p className="muted" style={{ margin: 0 }}>
						删除后不能下载或回读。消息和已有回复会保留，恢复旧备份可能带回原件。
					</p>
					<output id="attachment-delete-error" className="notice" hidden={!deleteError}>
						{deleteError}
					</output>
					<div className="modal-actions">
						<button
							type="button"
							id="attachment-delete-cancel"
							className="btn"
							disabled={deleteBusy}
							onClick={onCloseDeleteDialog}
						>
							取消
						</button>
						<button
							type="submit"
							id="attachment-delete-confirm"
							className="btn btn-danger-solid"
							disabled={deleteBusy}
						>
							删除原件
						</button>
					</div>
				</form>
			</Modal>

			<Modal
				id="resend-dialog"
				open={Boolean(resendTarget)}
				title="确认重新发送？"
				titleId="resend-dialog-title"
				onClose={onCloseResendDialog}
			>
				<form
					id="resend-form"
					className="modal-body"
					onSubmit={(event) => {
						event.preventDefault();
						if (resendTarget) onConfirmResend(resendTarget.requestId, resendTarget.includeAttachments);
					}}
				>
					{resendTarget?.mayHaveSideEffects && (
						<p className="muted" style={{ margin: 0 }}>
							原请求可能已执行记录或记忆写入，这些操作不会撤销。重新发送会作为新消息追加到会话底部，原记录保持不变。
						</p>
					)}
					{resendTarget?.hasDeletedAttachment && (
						<p className="muted" style={{ margin: 0 }}>
							原消息中有附件原件已删除，本次只会重新发送文字内容。
						</p>
					)}
					<output id="resend-error" className="notice" hidden={!resendError}>
						{resendError}
					</output>
					<div className="modal-actions">
						<button
							type="button"
							id="resend-cancel"
							className="btn"
							disabled={Boolean(resendingId)}
							onClick={onCloseResendDialog}
						>
							取消
						</button>
						<button type="submit" id="resend-confirm" className="btn btn-primary" disabled={Boolean(resendingId)}>
							{resendingId ? "正在发送…" : "确认重新发送"}
						</button>
					</div>
				</form>
			</Modal>
		</>
	);
}
