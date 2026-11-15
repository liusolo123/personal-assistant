// The shell: renders the gateway snapshot and keeps the page live over SSE. The page never derives state by itself;
// it applies the same events every other tab receives.

const shell = document.getElementById("shell");
const threadsEl = document.getElementById("threads");
const messagesEl = document.getElementById("messages");
const chatTitleEl = document.getElementById("chat-title");
const chatSubEl = document.getElementById("chat-sub");
const taskCountEl = document.getElementById("task-count");
const approvalCountEl = document.getElementById("approval-count");
const inputEl = document.getElementById("input");
const sendEl = document.getElementById("send");
const composerEl = document.getElementById("composer");
const errorEl = document.getElementById("error");
const connEl = document.getElementById("conn");
const connTextEl = document.getElementById("conn-text");
const menuEl = document.getElementById("menu");
const scrimEl = document.getElementById("scrim");
const searchEl = document.getElementById("search");
const uploadEl = document.getElementById("upload");
const fileEl = document.getElementById("file");
const newChatEl = document.getElementById("new-chat");
const sidebarToggleEl = document.getElementById("sidebar-toggle");
const sidebarOpenEl = document.getElementById("sidebar-open");

const state = { threads: [], messages: [], goals: [], attachments: [], tasks: [], approvals: [] };
const streaming = new Map();
let activeThreadId = null;
let source = null;
let errorTimer = 0;
let ready = false;

const EVENT_TYPES = [
	"snapshot",
	"thread.created",
	"message.created",
	"message.delta",
	"goal.updated",
	"attachment.created",
	"task.updated",
	"approval.requested",
	"approval.resolved",
];

const TASK_STATUS = {
	running: { text: "运行中", className: "running" },
	waiting: { text: "等待确认", className: "waiting" },
	completed: { text: "已完成", className: "done" },
	cancelled: { text: "已取消", className: "cancelled" },
};
const narrow = window.matchMedia("(max-width: 760px)");

connect();

function connect() {
	if (source) source.close();
	source = new EventSource("/api/events");
	source.onopen = () => setConnected(true);
	source.onerror = () => setConnected(false);
	for (const type of EVENT_TYPES) {
		source.addEventListener(type, (event) => handleEvent(type, JSON.parse(event.data)));
	}
}

function setConnected(connected) {
	connEl.classList.toggle("offline", !connected);
	connEl.querySelector(".dot").classList.toggle("live", connected);
	connTextEl.textContent = connected ? "本机 · 已连接" : "本机 · 重连中";
}

function handleEvent(type, event) {
	if (type === "snapshot") {
		applySnapshot(event.state);
		return;
	}
	if (type === "thread.created") {
		if (!state.threads.some((thread) => thread.id === event.thread.id)) state.threads.push(event.thread);
		renderThreads();
		return;
	}
	if (type === "message.created") {
		state.messages.push(event.message);
		if (event.message.threadId === activeThreadId) {
			removeStreaming(event.message.id);
			appendMessage(event.message);
			scrollToBottom();
		}
		return;
	}
	if (type === "message.delta") {
		applyDelta(event);
		return;
	}
	if (type === "goal.updated") {
		const stored = state.goals.find((goal) => goal.id === event.goal.id);
		if (stored) state.goals = state.goals.map((goal) => (goal.id === event.goal.id ? event.goal : goal));
		else state.goals.push(event.goal);
		updateGoalCard(event.goal);
		renderThreads();
		return;
	}
	if (type === "attachment.created") {
		if (!state.attachments.some((attachment) => attachment.id === event.attachment.id)) {
			state.attachments.push(event.attachment);
		}
		refreshAttachment(event.attachment);
		return;
	}
	if (type === "task.updated") {
		const stored = state.tasks.find((task) => task.id === event.task.id);
		if (stored) state.tasks = state.tasks.map((task) => (task.id === event.task.id ? event.task : task));
		else state.tasks.push(event.task);
		updateTaskCard(event.task);
		const thread = activeThread();
		if (thread) updateHead(thread);
		return;
	}
	if (type === "approval.requested" || type === "approval.resolved") {
		const stored = state.approvals.find((approval) => approval.id === event.approval.id);
		if (stored) {
			state.approvals = state.approvals.map((approval) =>
				approval.id === event.approval.id ? event.approval : approval,
			);
		} else {
			state.approvals.push(event.approval);
		}
		updateApprovalCard(event.approval);
		const thread = activeThread();
		if (thread) updateHead(thread);
		renderThreads();
	}
}

function applySnapshot(next) {
	state.threads = next.threads;
	state.messages = next.messages;
	state.goals = next.goals;
	state.attachments = next.attachments;
	state.tasks = next.tasks;
	state.approvals = next.approvals;
	ensureActiveThread();
	renderThreads();
	renderChat();
	if (!ready) {
		ready = true;
		requestAnimationFrame(() => document.body.classList.add("ready"));
	}
}

function ensureActiveThread() {
	if (activeThreadId && state.threads.some((thread) => thread.id === activeThreadId)) return;
	const main = state.threads.find((thread) => thread.kind === "main");
	activeThreadId = (main ?? state.threads[0])?.id ?? null;
}

function activeThread() {
	return state.threads.find((thread) => thread.id === activeThreadId);
}

function renderThreads() {
	threadsEl.replaceChildren();
	const query = searchEl.value.trim().toLowerCase();
	const matches = (thread) => query.length === 0 || thread.title.toLowerCase().includes(query);
	const main = state.threads.filter((thread) => thread.kind === "main" && matches(thread));
	const side = state.threads.filter((thread) => thread.kind === "side" && matches(thread));

	if (main.length > 0) {
		threadsEl.append(sectionLabel("会话"));
		for (const thread of main) threadsEl.append(threadButton(thread));
	}
	if (side.length > 0 || query.length === 0) {
		threadsEl.append(sectionLabel("旁聊"));
		for (const thread of side) threadsEl.append(threadButton(thread));
	}
	if (main.length === 0 && side.length === 0) {
		const empty = document.createElement("div");
		empty.className = "empty";
		empty.textContent = "没有匹配的对话";
		threadsEl.append(empty);
	}
}

function sectionLabel(text) {
	const section = document.createElement("div");
	section.className = "section";
	section.textContent = text;
	return section;
}

async function createThread() {
	const count = state.threads.filter((thread) => thread.kind === "side").length + 1;
	try {
		const response = await fetch("/api/threads", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ title: `旁聊 ${count}` }),
		});
		const payload = await response.json().catch(() => null);
		if (!response.ok) {
			throw new Error(payload?.error?.message ?? `创建失败（${response.status}）`);
		}
		const thread = payload.thread;
		if (!state.threads.some((existing) => existing.id === thread.id)) state.threads.push(thread);
		selectThread(thread.id);
		renderThreads();
		inputEl.focus();
	} catch (error) {
		showError(`旁聊没有创建：${error instanceof Error ? error.message : String(error)}`);
	}
}

function threadButton(thread) {
	const button = document.createElement("button");
	button.type = "button";
	button.className = thread.id === activeThreadId ? "thread active" : "thread";
	button.dataset.threadId = thread.id;
	button.dataset.kind = thread.kind;
	if (thread.id === activeThreadId) button.setAttribute("aria-current", "page");

	button.innerHTML =
		'<span class="t-dot" aria-hidden="true"></span>' +
		'<span class="t-main"><span class="t-title"></span><span class="t-sub"></span></span>';
	button.querySelector(".t-title").textContent = thread.title;
	button.querySelector(".t-sub").textContent = thread.subtitle;

	const goal = state.goals.find((candidate) => candidate.threadId === thread.id);
	if (goal) {
		const progress = document.createElement("span");
		progress.className = "mini-progress";
		progress.setAttribute("aria-label", `完成度 ${goal.progress}%`);
		const bar = document.createElement("i");
		bar.style.width = `${goal.progress}%`;
		progress.append(bar);
		button.append(progress);
	}

	const pending = state.approvals.filter(
		(approval) => approval.threadId === thread.id && approval.status === "pending",
	).length;
	if (pending > 0) {
		const badge = document.createElement("span");
		badge.className = "badge";
		badge.setAttribute("aria-label", `${pending} 个待确认`);
		badge.textContent = String(pending);
		button.append(badge);
	}
	return button;
}

function renderChat() {
	messagesEl.replaceChildren();
	streaming.clear();
	const thread = activeThread();
	if (!thread) return;

	const day = document.createElement("div");
	day.className = "day";
	day.textContent = "今天";
	messagesEl.append(day);

	const messages = state.messages.filter((message) => message.threadId === thread.id);
	if (messages.length === 0) {
		const empty = document.createElement("div");
		empty.className = "empty";
		empty.textContent = "这条线程还没有消息。发第一条吧。";
		messagesEl.append(empty);
	}
	for (const message of messages) appendMessage(message);
	renderCards(thread);
	updateHead(thread);
	scrollToBottom();
}

function renderCards(thread) {
	for (const goal of state.goals.filter((candidate) => candidate.threadId === thread.id)) {
		messagesEl.append(goalCard(goal));
	}
	for (const task of state.tasks.filter((candidate) => candidate.threadId === thread.id)) {
		messagesEl.append(taskCard(task));
	}
	for (const approval of state.approvals.filter((candidate) => candidate.threadId === thread.id)) {
		messagesEl.append(approvalCard(approval));
	}
}

function goalCard(goal) {
	const row = document.createElement("div");
	row.className = "msg";
	row.dataset.goalId = goal.id;
	row.innerHTML =
		'<span class="avatar" aria-hidden="true"><svg class="icon"><use href="#i-sparkles"/></svg></span>' +
		'<div class="card">' +
		'<div class="card-head"><svg class="icon" aria-hidden="true"><use href="#i-target"/></svg><h2></h2>' +
		'<span class="status"><span class="dot"></span>进行中</span></div>' +
		'<div class="progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-label="本周完成度"><i></i></div>' +
		'<div class="progress-labels"><span class="goal-week"></span><span class="goal-next"></span></div>' +
		'<p class="plan goal-plan"></p>' +
		"</div>";
	fillGoalCard(row, goal);
	return row;
}

function fillGoalCard(row, goal) {
	row.querySelector("h2").textContent = `${goal.title} · ${goal.weekLabel}`;
	const progress = row.querySelector(".progress");
	progress.setAttribute("aria-valuenow", String(goal.progress));
	row.querySelector(".progress i").style.width = `${goal.progress}%`;

	const week = row.querySelector(".goal-week");
	week.replaceChildren("本周 ");
	const value = document.createElement("b");
	value.textContent = `${goal.progress}%`;
	week.append(value, ` · ${goal.deltaLabel}`);
	row.querySelector(".goal-next").textContent = goal.nextCheck;
	row.querySelector(".goal-plan").textContent = `计划：${goal.plan}`;
}

function updateGoalCard(goal) {
	const row = messagesEl.querySelector(`[data-goal-id="${CSS.escape(goal.id)}"]`);
	if (row) {
		fillGoalCard(row, goal);
		return;
	}
	const thread = activeThread();
	if (thread && goal.threadId === thread.id) messagesEl.append(goalCard(goal));
}

function taskCard(task) {
	const row = document.createElement("div");
	row.className = "msg";
	row.dataset.taskId = task.id;
	row.innerHTML =
		'<span class="avatar" aria-hidden="true"><svg class="icon"><use href="#i-sparkles"/></svg></span>' +
		'<div class="card">' +
		'<div class="card-head"><svg class="icon" aria-hidden="true"><use href="#i-check-square"/></svg><h2></h2>' +
		'<span class="status"></span></div>' +
		'<div class="steps"></div>' +
		'<div class="card-foot"><span class="time"></span></div>' +
		"</div>";
	fillTaskCard(row, task);
	return row;
}

function fillTaskCard(row, task) {
	row.querySelector("h2").textContent = task.title;
	const statusInfo = TASK_STATUS[task.status] ?? TASK_STATUS.running;
	const status = row.querySelector(".status");
	status.className = `status ${statusInfo.className}`;
	status.replaceChildren();
	const dot = document.createElement("span");
	dot.className = "dot";
	status.append(dot, statusInfo.text);

	const steps = row.querySelector(".steps");
	steps.replaceChildren();
	for (const step of task.steps) {
		const element = document.createElement("div");
		element.className = `step ${step.state}`;
		const mark = document.createElement("span");
		mark.className = "mark";
		if (step.state === "done") {
			mark.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-check"/></svg>';
		}
		element.append(mark, step.title);
		steps.append(element);
	}
	row.querySelector(".time").textContent = task.workerLabel;
}

function updateTaskCard(task) {
	const row = messagesEl.querySelector(`[data-task-id="${CSS.escape(task.id)}"]`);
	if (row) {
		fillTaskCard(row, task);
		return;
	}
	const thread = activeThread();
	if (thread && task.threadId === thread.id) messagesEl.append(taskCard(task));
}

function approvalCard(approval) {
	const row = document.createElement("div");
	row.className = "msg";
	row.dataset.approvalId = approval.id;
	row.innerHTML =
		'<span class="avatar" aria-hidden="true"><svg class="icon"><use href="#i-sparkles"/></svg></span>' +
		'<div class="approval">' +
		'<div class="card-head"><svg class="icon" aria-hidden="true"><use href="#i-up"/></svg><h2></h2>' +
		'<span class="status"></span></div>' +
		'<div class="diff"><span class="scope"></span></div>' +
		'<div class="card-foot"><button class="primary" type="button"></button>' +
		'<button class="ghost" type="button"></button><span class="time"></span></div>' +
		"</div>";
	fillApprovalCard(row, approval);
	return row;
}

const APPROVAL_STATUS = {
	pending: { className: "waiting", text: "待确认" },
	confirmed: { className: "done", text: "已确认" },
	declined: { className: "cancelled", text: "已拒绝" },
};

function fillApprovalCard(row, approval) {
	row.querySelector("h2").textContent = approval.title;
	const statusInfo = APPROVAL_STATUS[approval.status] ?? APPROVAL_STATUS.pending;
	const status = row.querySelector(".status");
	status.className = `status ${statusInfo.className}`;
	status.textContent = statusInfo.text;
	row.querySelector(".scope").textContent = approval.scope;

	const confirm = row.querySelector(".primary");
	const decline = row.querySelector(".ghost");
	const pending = approval.status === "pending";
	confirm.textContent = "确认推送";
	decline.textContent = "拒绝";
	confirm.disabled = !pending;
	decline.disabled = !pending;
	confirm.onclick = pending ? () => void decideApproval(approval.id, "confirm") : null;
	decline.onclick = pending ? () => void decideApproval(approval.id, "decline") : null;
	row.querySelector(".time").textContent = pending ? "等待你的确认" : "已处理";
}

function updateApprovalCard(approval) {
	const row = messagesEl.querySelector(`[data-approval-id="${CSS.escape(approval.id)}"]`);
	if (row) {
		fillApprovalCard(row, approval);
		return;
	}
	const thread = activeThread();
	if (thread && approval.threadId === thread.id) messagesEl.append(approvalCard(approval));
}

async function decideApproval(id, decision) {
	const row = messagesEl.querySelector(`[data-approval-id="${CSS.escape(id)}"]`);
	if (row) {
		for (const button of row.querySelectorAll("button")) button.disabled = true;
	}
	try {
		const response = await fetch(`/api/approvals/${encodeURIComponent(id)}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ decision }),
		});
		const payload = await response.json().catch(() => null);
		if (!response.ok && response.status !== 409) {
			throw new Error(payload?.error?.message ?? `处理失败（${response.status}）`);
		}
	} catch (error) {
		showError(`确认没有提交：${error instanceof Error ? error.message : String(error)}`);
		const stored = state.approvals.find((approval) => approval.id === id);
		if (row && stored) fillApprovalCard(row, stored);
	}
}

function updateHead(thread) {
	chatTitleEl.textContent = thread.title;
	const dot = document.createElement("span");
	dot.className = "dot live";
	dot.setAttribute("aria-hidden", "true");
	chatTitleEl.append(dot);

	chatSubEl.replaceChildren();
	const subtitle = document.createElement("span");
	subtitle.textContent = thread.subtitle || (thread.kind === "main" ? "主线程" : "旁聊");
	chatSubEl.append(subtitle);

	taskCountEl.textContent = String(state.tasks.filter((task) => task.threadId === thread.id).length);
	approvalCountEl.textContent = String(
		state.approvals.filter((approval) => approval.threadId === thread.id && approval.status === "pending").length,
	);
}

function appendMessage(message) {
	if (message.kind === "pointer") {
		const pointer = document.createElement("div");
		pointer.className = "pointer";
		pointer.textContent = message.text;
		messagesEl.append(pointer);
		return;
	}

	if (message.kind === "attachment") {
		const attachment = state.attachments.find((candidate) => candidate.messageId === message.id);
		messagesEl.append(attachmentRow(message, attachment));
		return;
	}

	const row = document.createElement("div");
	row.className = message.role === "user" ? "msg user" : "msg";
	row.dataset.messageId = message.id;
	if (message.role !== "user") {
		row.innerHTML =
			'<span class="avatar" aria-hidden="true"><svg class="icon"><use href="#i-sparkles"/></svg></span>';
	}
	const bubble = document.createElement("div");
	bubble.className = "bubble";
	const paragraph = document.createElement("p");
	paragraph.textContent = message.text;
	bubble.append(paragraph);
	row.append(bubble);
	messagesEl.append(row);
}

function attachmentRow(message, attachment) {
	const row = document.createElement("div");
	row.className = "msg user";
	row.dataset.messageId = message.id;

	if (!attachment) {
		row.innerHTML =
			'<div class="upload upload-pending"><span class="thumb"><svg class="icon" aria-hidden="true"><use href="#i-file"/></svg></span>' +
			'<span class="meta"><span class="name">正在保存…</span></span></div>';
		return row;
	}

	const link = document.createElement("a");
	link.className = "upload";
	link.href = attachmentUrl(attachment.id);
	link.target = "_blank";
	link.rel = "noreferrer";

	const thumb = document.createElement("span");
	thumb.className = "thumb";
	if (attachment.mime.startsWith("image/")) {
		const image = document.createElement("img");
		image.src = attachmentUrl(attachment.id);
		image.alt = attachment.filename;
		image.loading = "lazy";
		thumb.append(image);
	} else {
		thumb.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-file"/></svg>';
	}

	const meta = document.createElement("span");
	meta.className = "meta";
	const name = document.createElement("span");
	name.className = "name";
	name.textContent = attachment.filename;
	const size = document.createElement("span");
	size.className = "size";
	size.textContent = `${formatBytes(attachment.size)} · ${typeLabel(attachment.mime)}`;
	meta.append(name, size);

	link.append(thumb, meta);
	row.append(link);
	return row;
}

function refreshAttachment(attachment) {
	const message = state.messages.find((candidate) => candidate.id === attachment.messageId);
	if (!message) return;
	const row = messagesEl.querySelector(`[data-message-id="${CSS.escape(attachment.messageId)}"]`);
	if (row) row.replaceWith(attachmentRow(message, attachment));
}

function attachmentUrl(id) {
	return `/api/attachments/${encodeURIComponent(id)}`;
}

function formatBytes(size) {
	if (size < 1024) return `${size} B`;
	if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
	return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function typeLabel(mime) {
	if (mime === "application/pdf") return "PDF";
	if (mime === "text/plain") return "TXT";
	return (mime.split("/")[1] ?? "").toUpperCase();
}

uploadEl.addEventListener("click", () => fileEl.click());

fileEl.addEventListener("change", () => {
	const file = fileEl.files?.[0];
	if (file) void uploadFile(file);
});

async function uploadFile(file) {
	uploadEl.disabled = true;
	const thread = activeThread();
	const query = thread ? `?threadId=${encodeURIComponent(thread.id)}` : "";
	try {
		const response = await fetch(`/api/attachments${query}`, {
			method: "POST",
			headers: {
				"content-type": file.type || "application/octet-stream",
				"x-filename": encodeURIComponent(file.name),
			},
			body: file,
		});
		const payload = await response.json().catch(() => null);
		if (!response.ok) {
			throw new Error(payload?.error?.message ?? `上传失败（${response.status}）`);
		}
	} catch (error) {
		showError(`文件没有上传：${error instanceof Error ? error.message : String(error)}`);
	} finally {
		fileEl.value = "";
		uploadEl.disabled = false;
	}
}

function applyDelta(event) {
	if (event.threadId !== activeThreadId) return;
	let entry = streaming.get(event.messageId);
	if (!entry) {
		const row = document.createElement("div");
		row.className = "msg";
		row.innerHTML =
			'<span class="avatar" aria-hidden="true"><svg class="icon"><use href="#i-sparkles"/></svg></span>' +
			'<div class="bubble streaming"><span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span></div>';
		messagesEl.append(row);
		entry = { row, bubble: row.querySelector(".bubble"), text: "" };
		streaming.set(event.messageId, entry);
	}
	entry.text += event.delta;
	entry.bubble.classList.remove("streaming");
	entry.bubble.textContent = entry.text;
	scrollToBottom();
}

function removeStreaming(messageId) {
	const entry = streaming.get(messageId);
	if (!entry) return;
	entry.row.remove();
	streaming.delete(messageId);
}

function scrollToBottom() {
	messagesEl.scrollTop = messagesEl.scrollHeight;
}

threadsEl.addEventListener("click", (event) => {
	const button = event.target.closest(".thread");
	if (!button) return;
	selectThread(button.dataset.threadId);
});

function selectThread(threadId) {
	if (!threadId || threadId === activeThreadId) {
		if (narrow.matches) setNav(false);
		return;
	}
	activeThreadId = threadId;
	renderThreads();
	renderChat();
	if (narrow.matches) setNav(false);
}

searchEl.addEventListener("input", renderThreads);

newChatEl.addEventListener("click", () => void createThread());

composerEl.addEventListener("submit", (event) => {
	event.preventDefault();
	void sendMessage();
});

inputEl.addEventListener("input", () => {
	updateSendState();
	autosizeInput();
});

// Enter sends; Shift+Enter keeps a newline in the textarea.
inputEl.addEventListener("keydown", (event) => {
	if (event.key === "Enter" && !event.shiftKey) {
		event.preventDefault();
		composerEl.requestSubmit();
	}
});

function autosizeInput() {
	inputEl.style.height = "auto";
	inputEl.style.height = `${Math.min(inputEl.scrollHeight, 120)}px`;
}

function updateSendState() {
	sendEl.disabled = inputEl.value.trim().length === 0;
}

async function sendMessage() {
	const text = inputEl.value.trim();
	if (text.length === 0) return;
	const thread = activeThread();
	try {
		const response = await fetch("/api/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ threadId: thread?.id, text }),
		});
		const payload = await response.json().catch(() => null);
		if (!response.ok) {
			throw new Error(payload?.error?.message ?? `发送失败（${response.status}）`);
		}
		inputEl.value = "";
		updateSendState();
		autosizeInput();
		inputEl.focus();
	} catch (error) {
		showError(`消息没有发出去：${error instanceof Error ? error.message : String(error)}`);
	}
}

function showError(message) {
	errorEl.textContent = message;
	errorEl.hidden = false;
	clearTimeout(errorTimer);
	errorTimer = setTimeout(() => {
		errorEl.hidden = true;
	}, 8000);
}

menuEl.addEventListener("click", () => setNav(!shell.classList.contains("nav-open")));

sidebarToggleEl.addEventListener("click", () => {
	if (narrow.matches) setNav(false);
	else setSidebarCollapsed(true);
});

sidebarOpenEl.addEventListener("click", () => setSidebarCollapsed(false));

scrimEl.addEventListener("click", () => setNav(false));

document.addEventListener("keydown", (event) => {
	if (event.key === "Escape") setNav(false);
});

function setNav(open) {
	shell.classList.toggle("nav-open", open);
	menuEl.setAttribute("aria-expanded", String(open));
	scrimEl.hidden = !open;
}

function setSidebarCollapsed(collapsed) {
	shell.classList.toggle("sidebar-closed", collapsed);
	sidebarToggleEl.setAttribute("aria-expanded", String(!collapsed));
}

updateSendState();
autosizeInput();
