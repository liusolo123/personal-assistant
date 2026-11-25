import { type ReactNode, useEffect, useRef } from "react";

type ModalProps = {
	id?: string;
	open: boolean;
	title: string;
	titleId: string;
	descriptionId?: string;
	onClose: () => void;
	children: ReactNode;
};

export function Modal({ id, open, title, titleId, descriptionId, onClose, children }: ModalProps) {
	const ref = useRef<HTMLDialogElement>(null);

	useEffect(() => {
		const dialog = ref.current;
		if (!dialog) return;
		if (open && !dialog.open) dialog.showModal();
		else if (!open && dialog.open) dialog.close();
	}, [open]);

	return (
		<dialog
			ref={ref}
			id={id}
			className="modal"
			aria-labelledby={titleId}
			aria-describedby={descriptionId}
			onCancel={(event) => {
				event.preventDefault();
				onClose();
			}}
			onMouseDown={(event) => {
				if (event.target === ref.current) onClose();
			}}
		>
			<div className="modal-header">
				<h2 id={titleId} className="modal-title">
					{title}
				</h2>
				<button type="button" className="btn btn-ghost" aria-label="关闭弹窗" onClick={onClose}>
					关闭
				</button>
			</div>
			<div className="modal-body">{children}</div>
		</dialog>
	);
}
