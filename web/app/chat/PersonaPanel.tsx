// Full-screen right-side panel that edits the user's persona and keeps chat drafts untouched (ADR 0040).
import { type FormEvent, useEffect, useRef, useState } from "react";
import type { PersonaFields, PersonaSnapshot } from "./types.ts";

export type PersonaSaveResult =
	| { ok: true; snapshot: PersonaSnapshot }
	| { ok: false; error: string; fields?: Record<string, string> };

type PersonaPanelProps = {
	open: boolean;
	snapshot: PersonaSnapshot | null;
	onClose: () => void;
	onSave: (fields: PersonaFields, version: number) => Promise<PersonaSaveResult>;
};

function fieldsOf(snapshot: PersonaSnapshot): PersonaFields {
	return {
		userAddress: snapshot.userAddress,
		assistantName: snapshot.assistantName,
		stylePresets: [...snapshot.stylePresets],
		styleNotes: snapshot.styleNotes,
		basePersona: snapshot.basePersona,
	};
}

function emptyFields(): PersonaFields {
	return { userAddress: "", assistantName: "", stylePresets: [], styleNotes: "", basePersona: "" };
}

function samePresets(left: string[], right: string[]): boolean {
	return left.length === right.length && left.every((id, index) => id === right[index]);
}

function sameFields(left: PersonaFields, right: PersonaFields): boolean {
	return (
		left.userAddress === right.userAddress &&
		left.assistantName === right.assistantName &&
		left.styleNotes === right.styleNotes &&
		left.basePersona === right.basePersona &&
		samePresets(left.stylePresets, right.stylePresets)
	);
}

function charCount(value: string): number {
	return [...value].length;
}

export function PersonaPanel({ open, snapshot, onClose, onSave }: PersonaPanelProps) {
	const dialogRef = useRef<HTMLDialogElement>(null);
	const firstFieldRef = useRef<HTMLInputElement>(null);
	const baselineRef = useRef<PersonaFields>(snapshot ? fieldsOf(snapshot) : emptyFields());
	const snapshotRef = useRef(snapshot);
	snapshotRef.current = snapshot;
	const [fields, setFields] = useState<PersonaFields>(() => (snapshot ? fieldsOf(snapshot) : emptyFields()));
	const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
	const [error, setError] = useState("");
	const [saving, setSaving] = useState(false);

	useEffect(() => {
		const dialog = dialogRef.current;
		if (!dialog) return;
		if (open && !dialog.open) dialog.showModal();
		else if (!open && dialog.open) dialog.close();
	}, [open]);

	useEffect(() => {
		if (!open) return;
		const current = snapshotRef.current;
		if (current) {
			const next = fieldsOf(current);
			baselineRef.current = next;
			setFields(next);
		}
		setFieldErrors({});
		setError("");
		firstFieldRef.current?.focus();
	}, [open]);

	useEffect(() => {
		if (!snapshot || !open) return;
		const next = fieldsOf(snapshot);
		const pristine = sameFields(fields, baselineRef.current);
		baselineRef.current = next;
		if (pristine && !sameFields(fields, next)) setFields(next);
	}, [snapshot, open, fields]);

	if (!open) {
		return <dialog ref={dialogRef} id="persona-panel" className="persona-panel" aria-label="角色设定" />;
	}
	if (!snapshot) {
		return (
			<dialog ref={dialogRef} id="persona-panel" className="persona-panel" aria-label="角色设定">
				<p className="persona-loading">正在加载角色设定…</p>
			</dialog>
		);
	}

	const { limits } = snapshot;
	const dirty = !sameFields(fields, baselineRef.current);
	const selectedLimitReached = fields.stylePresets.length >= limits.stylePresets;
	const resetDisabled = sameFields(fields, emptyFields());

	function update<K extends keyof PersonaFields>(key: K, value: PersonaFields[K]) {
		setFields((current) => ({ ...current, [key]: value }));
	}

	function togglePreset(id: string) {
		setFields((current) => {
			if (current.stylePresets.includes(id)) {
				return { ...current, stylePresets: current.stylePresets.filter((item) => item !== id) };
			}
			if (current.stylePresets.length >= limits.stylePresets) return current;
			return { ...current, stylePresets: [...current.stylePresets, id] };
		});
	}

	async function handleSubmit(event: FormEvent) {
		event.preventDefault();
		if (saving) return;
		const current = snapshotRef.current;
		if (!current) return;
		setSaving(true);
		setError("");
		setFieldErrors({});
		const result = await onSave(fields, current.version);
		setSaving(false);
		if (result.ok) {
			const next = fieldsOf(result.snapshot);
			baselineRef.current = next;
			setFields(next);
			return;
		}
		setError(result.error);
		if (result.fields) setFieldErrors(result.fields);
	}

	return (
		<dialog
			ref={dialogRef}
			id="persona-panel"
			className="persona-panel"
			aria-labelledby="persona-title"
			onCancel={(event) => {
				event.preventDefault();
				if (!saving) onClose();
			}}
			onClose={() => {
				if (open) onClose();
			}}
		>
			<form className="persona-form" onSubmit={handleSubmit} noValidate>
				<header className="persona-header">
					<div>
						<h2 id="persona-title">角色设定</h2>
						<p className="persona-subtitle">只影响称呼、语气与表达视角。事实严谨、工具规范与安全红线始终优先。</p>
					</div>
					<button
						type="button"
						className="btn btn-ghost"
						aria-label="关闭角色设定"
						disabled={saving}
						onClick={onClose}
					>
						关闭
					</button>
				</header>

				<div className="persona-body">
					{!snapshot.initialized && (
						<p className="persona-hint">
							还没有完成首次设定。保存后，角色设定将锁定为仅在此面板手动修改，对话中不再改写。
						</p>
					)}
					{error && (
						<output id="persona-error" className="notice persona-error">
							{error}
						</output>
					)}

					<section className="persona-section">
						<h3>称呼</h3>
						<label className="persona-field">
							<span className="persona-label">助理怎么称呼你</span>
							<input
								ref={firstFieldRef}
								type="text"
								name="userAddress"
								value={fields.userAddress}
								maxLength={limits.userAddress}
								placeholder="例如：老板、李工、小林"
								onChange={(event) => update("userAddress", event.target.value)}
							/>
							<span className="persona-meta">
								<span className="persona-field-error">{fieldErrors.userAddress}</span>
								<span>
									{charCount(fields.userAddress)}/{limits.userAddress}
								</span>
							</span>
						</label>
						<label className="persona-field">
							<span className="persona-label">你想怎么称呼助理</span>
							<input
								type="text"
								name="assistantName"
								value={fields.assistantName}
								maxLength={limits.assistantName}
								placeholder={`留空则使用 ${snapshot.defaultAssistantName}`}
								onChange={(event) => update("assistantName", event.target.value)}
							/>
							<span className="persona-meta">
								<span className="persona-field-error">{fieldErrors.assistantName}</span>
								<span>
									{charCount(fields.assistantName)}/{limits.assistantName}
								</span>
							</span>
						</label>
					</section>

					<section className="persona-section">
						<h3>
							回复风格
							<span className="persona-section-note">最多 {limits.stylePresets} 个预设</span>
						</h3>
						<div className="persona-presets">
							{snapshot.presets.map((preset) => {
								const selected = fields.stylePresets.includes(preset.id);
								return (
									<button
										key={preset.id}
										type="button"
										className="persona-preset"
										data-preset={preset.id}
										aria-pressed={selected}
										disabled={!selected && selectedLimitReached}
										onClick={() => togglePreset(preset.id)}
									>
										{preset.label}
									</button>
								);
							})}
						</div>
						<label className="persona-field">
							<span className="persona-label">风格补充说明</span>
							<textarea
								name="styleNotes"
								rows={3}
								value={fields.styleNotes}
								maxLength={limits.styleNotes}
								placeholder="例如：回答先给结论，再用一两句话解释。"
								onChange={(event) => update("styleNotes", event.target.value)}
							/>
							<span className="persona-meta">
								<span className="persona-field-error">{fieldErrors.styleNotes}</span>
								<span>
									{charCount(fields.styleNotes)}/{limits.styleNotes}
								</span>
							</span>
						</label>
					</section>

					<section className="persona-section">
						<h3>基础角色设定</h3>
						<label className="persona-field">
							<span className="persona-label">身份定位、沟通原则、擅长的视角</span>
							<textarea
								name="basePersona"
								rows={7}
								value={fields.basePersona}
								maxLength={limits.basePersona}
								placeholder="例如：你是一位沉稳的工程搭档，擅长把复杂问题拆成可执行的小步，说话不夸张。"
								onChange={(event) => update("basePersona", event.target.value)}
							/>
							<span className="persona-meta">
								<span className="persona-field-error">{fieldErrors.basePersona}</span>
								<span>
									{charCount(fields.basePersona)}/{limits.basePersona}
								</span>
							</span>
						</label>
					</section>
				</div>

				<footer className="persona-footer">
					<output className="persona-dirty" hidden={!dirty}>
						有未保存的更改
					</output>
					<button
						type="button"
						className="btn btn-subtle"
						disabled={saving || resetDisabled}
						onClick={() => {
							setFields(emptyFields());
							setFieldErrors({});
							setError("");
						}}
					>
						恢复默认（清空全部字段）
					</button>
					<button type="submit" className="btn btn-primary" disabled={saving}>
						{saving ? "正在保存…" : "保存"}
					</button>
				</footer>
			</form>
		</dialog>
	);
}
