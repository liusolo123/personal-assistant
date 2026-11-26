// Registers the interactive scheduled-job management tool for user conversations.
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { describeSchedule, formatLocalDateTime, parseSchedule } from "./proactive-schedule.ts";
import {
	maxActiveJobs,
	type ProactiveStore,
	type ScheduledJob,
	validJobBody,
	validJobTitle,
} from "./proactive-store.ts";

const scheduleSchema = Type.Union([
	Type.Object({
		kind: Type.Literal("once"),
		runAt: Type.String({ description: "一次性触发时间，格式 YYYY-MM-DDTHH:MM（按用户时区）" }),
	}),
	Type.Object({
		kind: Type.Literal("daily"),
		time: Type.String({ description: "每天触发时间，24 小时制 HH:MM" }),
	}),
	Type.Object({
		kind: Type.Literal("weekly"),
		weekdays: Type.Array(Type.Integer({ minimum: 1, maximum: 7 }), {
			minItems: 1,
			maxItems: 7,
			description: "周几列表：1=周一 .. 7=周日",
		}),
		time: Type.String({ description: "触发时间，24 小时制 HH:MM" }),
	}),
	Type.Object({
		kind: Type.Literal("monthly"),
		dayOfMonth: Type.Integer({ minimum: 1, maximum: 31, description: "每月几号（1-31，小月自动落在月末）" }),
		time: Type.String({ description: "触发时间，24 小时制 HH:MM" }),
	}),
]);

export function scheduledJobsTool(
	store: ProactiveStore,
	getInput: () => { requestId: string; text: string } | undefined,
) {
	return defineTool({
		name: "manage_scheduled_jobs",
		label: "管理定时任务",
		description:
			"查看、创建、修改、暂停、恢复或删除用户的定时任务（含「助理执行 agent_run」后台自动研究汇报与「直接提醒 direct_reminder」到点发送预设文案）。" +
			"所有任务完成后默认向主会话发送消息。仅在用户本轮对话明确要求或同意时才可执行写入操作（create/update/pause/resume/delete）；" +
			"如果你主动提议建立定时任务而用户尚未要求，不要调用写入，先用文字询问用户，待用户下一轮确认后再创建。" +
			"创建或修改成功后，回复中须明确写出任务名称、周期规则、下次触发时间及可在对话或「定时任务」页取消。",
		parameters: Type.Object(
			{
				action: Type.Union([
					Type.Literal("list"),
					Type.Literal("create"),
					Type.Literal("update"),
					Type.Literal("pause"),
					Type.Literal("resume"),
					Type.Literal("delete"),
				]),
				id: Type.Optional(Type.String({ description: "目标任务 ID（update/pause/resume/delete 必填）" })),
				title: Type.Optional(Type.String({ description: "简短任务名称（1-60 字）" })),
				mode: Type.Optional(
					Type.Union([Type.Literal("agent_run"), Type.Literal("direct_reminder")], {
						description: "agent_run=到点调用模型自主执行并汇报；direct_reminder=到点直接发送预设提醒文案",
					}),
				),
				schedule: Type.Optional(scheduleSchema),
				prompt: Type.Optional(Type.String({ description: "agent_run 模式下的后台任务指令说明（1-4000 字）" })),
				reminderText: Type.Optional(
					Type.String({ description: "direct_reminder 模式下到点直接发送的提醒文案（1-2000 字）" }),
				),
			},
			{ additionalProperties: false },
		),
		executionMode: "sequential",
		async execute(_toolCallId, params) {
			const input = getInput();
			if (!input) return reply("当前没有有效的用户对话轮次，无法操作定时任务。", true);
			const tz = store.timeZone;
			if (params.action === "list") {
				const jobs = store.listJobs().map((job) => formatJob(job, tz));
				return reply(jobs.length ? JSON.stringify(jobs) : "当前没有任何定时任务。");
			}
			if (!input.text.trim()) {
				return reply("缺少本轮用户原文授权，未修改定时任务。", true);
			}
			if (params.action === "create") {
				const title = params.title?.trim() ?? "";
				if (!validJobTitle(title)) return reply("任务名称须为 1 到 60 个字符。", true);
				if (params.mode !== "agent_run" && params.mode !== "direct_reminder") {
					return reply("请指定任务模式：agent_run 或 direct_reminder。", true);
				}
				const schedule = parseSchedule(params.schedule, tz);
				if (!schedule) return reply("周期规则格式不正确，请使用 once/daily/weekly/monthly。", true);
				const body =
					params.mode === "agent_run" ? (params.prompt?.trim() ?? "") : (params.reminderText?.trim() ?? "");
				if (!validJobBody(body, params.mode)) {
					return reply(
						params.mode === "agent_run"
							? "后台任务说明须为 1 到 4000 个字符。"
							: "提醒文案须为 1 到 2000 个字符。",
						true,
					);
				}
				const result = store.createJob({
					title,
					mode: params.mode,
					schedule,
					prompt: params.mode === "agent_run" ? body : undefined,
					reminderText: params.mode === "direct_reminder" ? body : undefined,
				});
				if (result.kind === "limit") return reply(`启用中的定时任务已达上限（${maxActiveJobs} 个）。`, true);
				if (result.kind === "past_once") return reply("一次性任务的触发时间必须晚于当前时间。", true);
				return reply(`已创建定时任务：\n${JSON.stringify(formatJob(result.job, tz))}`);
			}
			const id = params.id?.trim();
			if (!id) return reply("请提供目标任务 ID（可先调用 list 查询）。", true);
			if (params.action === "delete") {
				return store.deleteJob(id) ? reply(`已删除定时任务 ${id}。`) : reply("找不到指定的定时任务。", true);
			}
			if (params.action === "pause" || params.action === "resume") {
				const outcome = store.updateJob(id, { status: params.action === "pause" ? "paused" : "active" });
				if (outcome.kind === "updated") {
					return reply(
						`${params.action === "pause" ? "已暂停" : "已恢复"}定时任务：\n${JSON.stringify(formatJob(outcome.job, tz))}`,
					);
				}
				if (outcome.kind === "missing") return reply("找不到指定的定时任务。", true);
				if (outcome.kind === "limit") return reply(`启用中的定时任务已达上限（${maxActiveJobs} 个）。`, true);
				if (outcome.kind === "completed") return reply("一次性任务已完成，请先更新触发时间后再启用。", true);
				return reply("一次性任务的触发时间已过，请先更新触发时间。", true);
			}
			// update
			const existing = store.getJob(id);
			if (!existing) return reply("找不到指定的定时任务。", true);
			const title = params.title !== undefined ? params.title.trim() : undefined;
			if (title !== undefined && !validJobTitle(title)) return reply("任务名称须为 1 到 60 个字符。", true);
			const schedule = params.schedule !== undefined ? parseSchedule(params.schedule, tz) : undefined;
			if (params.schedule !== undefined && !schedule) return reply("周期规则格式不正确。", true);
			const prompt = params.prompt !== undefined ? params.prompt.trim() : undefined;
			if (prompt !== undefined && existing.mode === "agent_run" && !validJobBody(prompt, "agent_run")) {
				return reply("后台任务说明须为 1 到 4000 个字符。", true);
			}
			const reminderText = params.reminderText !== undefined ? params.reminderText.trim() : undefined;
			if (
				reminderText !== undefined &&
				existing.mode === "direct_reminder" &&
				!validJobBody(reminderText, "direct_reminder")
			) {
				return reply("提醒文案须为 1 到 2000 个字符。", true);
			}
			const outcome = store.updateJob(id, {
				title,
				schedule,
				prompt,
				reminderText,
				status: existing.status === "completed" && schedule ? "active" : undefined,
			});
			if (outcome.kind === "updated") {
				return reply(`已更新定时任务：\n${JSON.stringify(formatJob(outcome.job, tz))}`);
			}
			if (outcome.kind === "missing") return reply("找不到指定的定时任务。", true);
			if (outcome.kind === "limit") return reply(`启用中的定时任务已达上限（${maxActiveJobs} 个）。`, true);
			if (outcome.kind === "past_once") return reply("一次性任务的触发时间必须晚于当前时间。", true);
			return reply("一次性任务已完成。", true);
		},
	});
}

function formatJob(job: ScheduledJob, timeZone: string) {
	return {
		id: job.id,
		title: job.title,
		mode: job.mode,
		status: job.status,
		schedule: job.schedule,
		scheduleText: describeSchedule(job.schedule),
		nextRunAt: job.nextRunAt ? formatLocalDateTime(job.nextRunAt, timeZone) : null,
		lastStatus: job.lastStatus,
		...(job.prompt ? { prompt: job.prompt } : {}),
		...(job.reminderText ? { reminderText: job.reminderText } : {}),
	};
}

function reply(text: string, isError = false) {
	return { content: [{ type: "text" as const, text }], details: undefined, isError };
}
