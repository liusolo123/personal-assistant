// Exercises the production thread directory with a separate faux model per worker.
import assert from "node:assert/strict";
import { join } from "node:path";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getCurrentTools,
	InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import { type AgentSession, defineTool, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { listenMainThread } from "../../src/main-thread/http.ts";
import { memoryEntries } from "../../src/main-thread/memory-markdown.ts";
import { openPiSession } from "../../src/main-thread/pi-session.ts";
import { ThreadDirectory } from "../../src/main-thread/thread-directory.ts";
import { messageText } from "../../src/main-thread/transcript.ts";
import { readTurnContext, stripTurnContextText } from "../../src/main-thread/turn-context.ts";
import { markPersonaInitialized } from "../persona-support.ts";

const [, , dataDir, scenario] = process.argv;
markPersonaInitialized(dataDir);
let now = Date.parse(process.argv[4] ?? "2026-11-22T16:30:00Z");
const sessions = new Map<string, AgentSession>();
const pauses = new Map<string, () => void>();
const directory = await ThreadDirectory.open({
	dataDir,
	now: scenario === "goals" ? () => now : undefined,
	idleTimeoutMs: scenario === "eviction" ? 300 : undefined,
	onFatal(error) {
		console.error(error);
		process.exit(1);
	},
	async openSession(manager, id, tool, history, memory, goals) {
		const faux = fauxProvider({
			tokensPerSecond: 0,
			...(scenario === "attachments" ? { models: [{ id: "fixture", input: ["text", "image"] }] } : {}),
		});
		const runtime = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsPath: null,
			modelsStorePath: join(manager.getCwd(), "model-cache.json"),
			refreshOnCreate: false,
		});
		runtime.registerNativeProvider(faux.provider);
		const batch = defineTool({
			name: "batch_effect",
			label: "Batch effect",
			description: "Records a deterministic batch effect",
			parameters: Type.Object({ item: Type.Number() }),
			async execute(_call, { item }) {
				if (item === 2) await hold(id, "batch");
				return { content: [{ type: "text", text: `effect-${item}` }], details: undefined };
			},
		});
		faux.appendResponses(
			Array.from({ length: 75 }, () => async ({ messages }) => {
				const context = JSON.stringify(messages);
				if (id !== "main") assert.doesNotMatch(context, /main-only-source/);
				const last = messages.at(-1);
				const text = last?.role === "user" ? stripTurnContextText(last.content) : "";
				if (scenario === "failures") {
					if (text.startsWith("fail-rate-limit")) {
						return fauxAssistantMessage("", {
							stopReason: "error",
							errorMessage: "429 rate limit exceeded for sk-secret-do-not-leak-123456",
						});
					}
					if (text === "fail-auth") {
						return fauxAssistantMessage("", {
							stopReason: "error",
							errorMessage: "401 Unauthorized invalid_api_key",
						});
					}
					if (text === "fail-timeout") {
						throw new Error("fetch failed: ETIMEDOUT /internal/secret/path");
					}
					if (text === "fail-context") {
						return fauxAssistantMessage("", {
							stopReason: "error",
							errorMessage: "maximum context length exceeded",
						});
					}
					if (text === "fail-unknown") {
						return fauxAssistantMessage("", { stopReason: "error", errorMessage: "opaque upstream meltdown" });
					}
					if (
						text === "fail-once" &&
						messages.filter((m) => m.role === "user" && stripTurnContextText(m.content) === "fail-once")
							.length === 1
					) {
						return fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 Too Many Requests" });
					}
					if (text.startsWith("fail-attachment-once")) {
						const count = messages.filter(
							(m) => m.role === "user" && stripTurnContextText(m.content).startsWith("fail-attachment-once"),
						).length;
						if (count === 1) {
							return fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 Too Many Requests" });
						}
					}
					if (text === "fail-attachment-always") {
						return fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 Too Many Requests" });
					}
				}
				if (scenario === "attachments") {
					const images = messages.flatMap((message) =>
						message.role === "user" && typeof message.content !== "string"
							? message.content
									.filter((block) => block.type === "image")
									.map(({ mimeType, data }) => `${mimeType}:${data.slice(0, 8)}`)
							: [],
					);
					type Evidence = { file: string; source: string; text: string };
					const evidence: Evidence[] = [];
					for (const message of messages) {
						if (message.role !== "user" || typeof message.content === "string") continue;
						for (const block of message.content) {
							if (block.type === "text" && block.text.startsWith("以下附件片段"))
								evidence.push(...(JSON.parse(block.text.slice(block.text.indexOf("\n") + 1)) as Evidence[]));
						}
					}
					if (last?.role === "toolResult" && last.toolName === "save_goal_record") {
						const result = messageText(last.content);
						return fauxAssistantMessage(
							result.includes("已记录") ? "已记录训练" : result.includes("未重复记录") ? "已去重" : "未新增训练",
						);
					}
					if (text === "请记下 2025-11-24 户外跑 6 公里") {
						return fauxAssistantMessage(
							fauxToolCall("save_goal_record", {
								operation: { kind: "add", fact: { day: "2025-11-24", activity: "outdoor", notes: "6 公里" } },
							}),
						);
					}
					const steerFile = evidence.find(({ file }) => file === "steer-hold.md");
					if (steerFile && last?.role === "user") {
						return fauxAssistantMessage(fauxToolCall(batch.name, { item: 2 }));
					}
					const exercise = evidence.find(({ file }) => file.startsWith("workout") && file.endsWith(".md"));
					if (exercise) {
						const prefaceBlock =
							last?.role === "user" && typeof last.content !== "string"
								? last.content.find((block) => block.type === "text" && block.text.includes("附件"))
								: undefined;
						const preface = prefaceBlock?.type === "text" ? prefaceBlock.text : undefined;
						if (preface?.includes("来源会话：")) {
							assert.match(preface, /不要据此写入事实记录/);
						} else if (preface) {
							assert.doesNotMatch(preface, /只按用户当前问题/);
							assert.match(preface, /直接调用 save_goal_record 记录/);
						}
						const date = /2025-11-2[23](?=.*5 公里)/.exec(exercise.text);
						assert(date);
						return fauxAssistantMessage(
							fauxToolCall("save_goal_record", {
								operation: { kind: "add", fact: { day: date[0], activity: "outdoor", notes: "5 公里" } },
							}),
						);
					}
					if (text.startsWith("总结这些附件")) {
						assert.deepEqual(images, ["image/png:iVBORw0K", "image/jpeg:/9j/4AAQ", "image/webp:UklGRroA"]);
						assert(
							evidence.some(
								({ file, source, text }) =>
									file === "contract.pdf" && source === "第 1 页" && text.includes("AGREEMENT-PDF-ALPHA"),
							),
						);
						assert(
							evidence.some(
								({ file, source, text }) =>
									file === "contract.docx" && source.includes("段落") && text.includes("WORD-TABLE-BETA"),
							),
						);
						assert(
							evidence.some(
								({ source, text }) =>
									source === "工作表 Budget · 第 2 行" &&
									text.includes("B2: EXCEL-CELL-GAMMA") &&
									!text.includes("C2:"),
							),
						);
						assert(
							evidence.some(({ source, text }) => source === "幻灯片 2" && text === "POWERPOINT-SLIDE-DELTA"),
						);
						assert(
							evidence.some(
								({ source, text }) => source.includes("续约") && text.includes("LATE-MARKDOWN-VALUE"),
							),
						);
					} else if (text.startsWith("查「附件来源」旁聊里")) {
						assert(
							evidence.some(({ file, text }) => file === "contract.pdf" && text.includes("AGREEMENT-PDF-ALPHA")),
						);
						assert(!images.length);
					} else if (text.startsWith("查 notes.md")) {
						assert(
							evidence.some(({ file, text }) => file === "notes.md" && text.includes("LATE-MARKDOWN-VALUE")),
						);
						assert(!images.length);
					} else if (text.startsWith("帮我分析") && evidence.length) {
						assert.deepEqual(images, []);
						assert.deepEqual(
							evidence.map(({ file, text }) => [file, text]),
							[["运动记录.md", "周一跑了 5 公里"]],
						);
					} else {
						if (text === "hold reply") await hold(id, "holding");
					}
					return fauxAssistantMessage(evidence.length || images.length ? "附件证据已验证" : "无附件证据");
				}
				if (scenario === "goals") {
					if (text === "请记住我平时喜欢在户外跑步")
						return fauxAssistantMessage(
							fauxToolCall(memory.tool.name, {
								operation: { kind: "add" },
								kind: "statement",
								text: "我平时喜欢在户外跑步",
								basis: { kind: "requested" },
							}),
						);
					const [query, record, manage] = goals.tools;
					assert.deepEqual(
						goals.tools.map(({ name }) => name),
						["query_goals", "save_goal_record", "manage_goals"],
					);
					const system = messages[0];
					assert(system?.role === "system");
					const latestUser = messages.findLast((message) => message.role === "user");
					assert.match(readTurnContext(latestUser, "personal_assistant_goal_date") ?? "", /Asia\/Shanghai/);
					assert.equal(system.sections?.personal_assistant_goal_date, undefined);
					assert.equal(system.sections?.personal_assistant_active_goals, undefined);
					const directive = /^执行本轮目标操作\n(.+)$/.exec(text);
					if (directive) {
						const { kind, args } = JSON.parse(directive[1]) as {
							kind: "query" | "record" | "manage";
							args: Parameters<typeof fauxToolCall>[1];
						};
						return fauxAssistantMessage(fauxToolCall({ query, record, manage }[kind].name, args));
					}
					const workout = "昨晚七点半我在外面跑了五公里，这次帮我记一下。";
					const recordFirst = "帮我记下昨晚七点半在户外跑了五公里。不用设置目标或追踪。";
					if (text === workout || text === recordFirst) {
						return fauxAssistantMessage(
							fauxToolCall(record.name, {
								operation: {
									kind: "add",
									fact: { day: "昨天", time: "19:30", activity: "outdoor", notes: "5 公里" },
								},
							}),
						);
					}
					if (text === "上星期加起来我在外面跑了多少回？") {
						return fauxAssistantMessage(
							fauxToolCall(query.name, {
								operation: { kind: "statistics", metric: "weekly_runs", rule: "outdoor", week: "previous" },
							}),
						);
					}
					const compound = "把昨晚七点的户外跑记上，再把每周跑步次数改成只算户外跑。";
					if (text === compound)
						return fauxAssistantMessage(
							fauxToolCall(record.name, {
								operation: { kind: "add", fact: { day: "昨天", time: "19:00", activity: "outdoor" } },
							}),
						);
					const user = messages.findLast((message) => message.role === "user");
					if (last?.role === "toolResult" && user && stripTurnContextText(user.content) === compound) {
						if (last.toolName === record.name)
							return fauxAssistantMessage(fauxToolCall(query.name, { operation: { kind: "trackers" } }));
						if (last.toolName === query.name) {
							const { data } = JSON.parse(messageText(last.content)) as {
								data: { trackers: { id: string; revision: number }[] };
							};
							if (data.trackers.length !== 1) return fauxAssistantMessage("已记录训练。要修改哪一个追踪项？");
							const [tracker] = data.trackers;
							return fauxAssistantMessage(
								fauxToolCall(manage.name, {
									operation: {
										kind: "edit_tracker",
										trackerId: tracker.id,
										revision: tracker.revision,
										rule: "outdoor",
									},
								}),
							);
						}
					}
					if (text.startsWith("请解释这句"))
						return fauxAssistantMessage(
							fauxToolCall(manage.name, {
								operation: { kind: "create_goal", title: "运动" },
							}),
						);
					if (last?.role === "toolResult") return fauxAssistantMessage(messageText(last.content));
				}
				if (scenario === "memory") {
					const system = messages[0];
					const latestUser = messages.findLast((message) => message.role === "user");
					const section = readTurnContext(latestUser, "personal_assistant_memory");
					const markdown = section ? JSON.parse(section.slice(section.indexOf("\n") + 1)) : null;
					const refs = readTurnContext(latestUser, "personal_assistant_memory_refs");
					const parsedRefs = refs
						? (JSON.parse(refs.slice(refs.indexOf("\n") + 1)) as {
								entries: { ref: string; kind: string }[];
								userRefs: (number | null)[];
							})
						: null;
					console.log(
						`memory-call ${JSON.stringify({ id, text: text.replace(/(?:regular history filler ){2,}/g, "[filler]"), markdown, system: system?.role === "system" ? JSON.stringify(system) : null, refs: parsedRefs, context: context.replace(/(?:regular history filler ){2,}/g, "[filler]") })}`,
					);
					if (text === "run memory batch") return fauxAssistantMessage(fauxToolCall(batch.name, { item: 2 }));
					if (parsedRefs && last?.role === "user") {
						const { entries, userRefs } = parsedRefs;
						const command = /^模拟工具\n(.+)$/.exec(text);
						if (command) {
							const {
								text: value,
								target,
								evidence,
								cite,
								pause,
								kind,
								operation,
							} = JSON.parse(command[1]) as {
								text: string;
								target?: number;
								evidence?: number[];
								cite?: number[];
								pause?: boolean;
								kind?: string;
								operation?: string;
							};
							if (pause) await hold(id, "memory-holding");
							const entryRef = (index: number) => entries[index]?.ref ?? `missing-${index}`;
							return fauxAssistantMessage(
								fauxToolCall(memory.tool.name, {
									operation:
										target !== undefined
											? { kind: "update", ref: entryRef(target) }
											: { kind: operation ?? "add" },
									kind: kind ?? "statement",
									text: value,
									basis:
										evidence || cite
											? {
													kind: "automatic",
													messages: (evidence ?? []).map(
														(index) => userRefs.toReversed().at(index) ?? 1000 + index,
													),
													entries: (cite ?? []).map(entryRef),
												}
											: { kind: "requested" },
								}),
							);
						}
						const correction = /^把记忆里的(.+)改成(.+)$/.exec(text);
						if (correction) {
							const parsedEntries = memoryEntries(markdown);
							const index = parsedEntries.findIndex((entry) => entry.text.includes(correction[1]));
							const target = index >= 0 ? entries[index] : undefined;
							assert(target);
							return fauxAssistantMessage(
								fauxToolCall(memory.tool.name, {
									operation: { kind: "update", ref: target.ref },
									kind: "statement",
									text: correction[2],
									basis: { kind: "requested" },
								}),
							);
						}
						if (text === "记住这件事") {
							const prior = messages.filter((message) => message.role === "user").at(-2);
							if (!prior) return fauxAssistantMessage("你想记住哪件事？");
							return fauxAssistantMessage(
								fauxToolCall(memory.tool.name, {
									operation: { kind: "add" },
									kind: "statement",
									text: stripTurnContextText(prior.content),
									basis: { kind: "requested" },
								}),
							);
						}
						const explicit = /^(?:请)?记住[：:]?\s*(.+)$/.exec(text);
						if (explicit)
							return fauxAssistantMessage(
								fauxToolCall(memory.tool.name, {
									operation: { kind: "add" },
									kind: "statement",
									text: explicit[1],
									basis: { kind: "requested" },
								}),
							);
						const automatic = new Map([
							["我的项目笔记一直用 Markdown，方便放进 Git", "项目笔记使用 Markdown，便于用 Git 管理"],
							["我做笔记时喜欢纸笔", "我做笔记时偏好纸笔"],
							["我工作时喜欢纯音乐", "我工作时偏好纯音乐"],
						]);
						const candidate = automatic.get(text);
						if (candidate)
							return fauxAssistantMessage(
								fauxToolCall(memory.tool.name, {
									operation: { kind: "add" },
									kind: "statement",
									text: candidate,
									basis: { kind: "automatic", messages: [1], entries: [] },
								}),
							);
					}
					if (last?.role === "toolResult" && last.toolName === memory.tool.name) {
						if (last.isError) return fauxAssistantMessage("tool rejected the call");
						const user = messages.findLast((message) => message.role === "user");
						assert(user);
						const input = stripTurnContextText(user.content);
						if (input.includes("停止后保留")) await hold(id, "memory-saved");
						if (input.includes("失败后保留")) return fauxAssistantMessage("", { stopReason: "error" });
						const { code } = JSON.parse(messageText(last.content)) as { code: string };
						return fauxAssistantMessage(
							input.startsWith("模拟工具")
								? code
								: code !== "saved"
									? code
									: /^(请)?记住|^把记忆/.test(input)
										? "已记忆"
										: "普通回复",
						);
					}
				}
				if (text === "hold reply" || text === "main-only-source hold reply" || text === "side-only hold reply") {
					await hold(id, "holding");
				}
				if (scenario === "insert") {
					if (text === "run batch")
						return fauxAssistantMessage([
							fauxToolCall(batch.name, { item: 1 }),
							fauxToolCall(batch.name, { item: 2 }),
						]);
					if (text === "inserted correction") {
						const previous = messages.slice(-3, -1);
						assert.deepEqual(
							previous.map((message) =>
								message.role === "toolResult" ? messageText(message.content) : message.role,
							),
							["effect-1", "effect-2"],
						);
						assert.doesNotMatch(context, /normal queued message/);
						console.log("saw correction after both tools");
						return fauxAssistantMessage("Corrected answer");
					}
					if (text === "normal queued message") assert.doesNotMatch(context, /never inject/);
				}
				if (scenario === "history" && id === "main") {
					const toolNames = getCurrentTools(messages).map(({ name }) => name);
					if (toolNames.length > 0) {
						assert(toolNames.includes("list_threads"));
						assert(toolNames.includes("read_thread_history"));
						assert(!toolNames.some((name) => /rename|archive|restore/i.test(name)));
					}
					if (last?.role === "toolResult" && last.toolName === "list_threads") {
						const threads = JSON.parse(messageText(last.content)) as {
							id: string;
							title: string;
							state: string;
						}[];
						const user = messages.findLast((message) => message.role === "user");
						const input = user ? stripTurnContextText(user.content) : "";
						if (input === "check cross-thread budget") {
							const sides = threads.filter((item) => item.id !== "main");
							return fauxAssistantMessage(
								sides.map((item) =>
									fauxToolCall("read_thread_history", { threadId: item.id, keywords: "archive-marker" }),
								),
							);
						}
						const archived = threads.find((item) => item.title === "旧计划" && item.state === "archived");
						assert(archived, `missing archived 旧计划 in ${messageText(last.content)}`);
						return fauxAssistantMessage(
							fauxToolCall("read_thread_history", { threadId: archived.id, keywords: "archive-marker" }),
						);
					}
					if (last?.role === "toolResult" && last.toolName === "read_thread_history") {
						const userIndex = messages.findLastIndex((message) => message.role === "user");
						const user = messages[userIndex];
						const input = user?.role === "user" ? stripTurnContextText(user.content) : "";
						const results = messages.slice(userIndex + 1).filter((message) => message.role === "toolResult");
						const texts = results.map((item) => messageText(item.content));
						if (input === "check cross-thread budget") {
							return fauxAssistantMessage(
								texts.some((item) => item.includes("已达上限")) ? "Budget capped" : "No cap",
							);
						}
						const joined = texts.join("\n");
						assert.match(joined, /archive-value-xyz/);
						assert.doesNotMatch(joined, /unrelated-value-xyz|different-source-xyz/);
						console.log(input.includes("原话") ? "isolated quote" : "isolated paraphrase");
						return fauxAssistantMessage(
							input.includes("原话")
								? "来源会话：旧计划\n\n原话：archive-value-xyz"
								: "来源会话：旧计划\n\nTemporary paraphrase",
						);
					}
					if (text === "check cross-thread budget") assert.doesNotMatch(context, /archive-value-xyz/);
					assert.doesNotMatch(context, /unrelated-value-xyz|different-source-xyz/);
					if (
						text === "帮我看看已归档的旧计划里上次定的是周几跑" ||
						text === "把『旧计划』里关于 archive-marker 的原话发给我。" ||
						text === "check cross-thread budget"
					) {
						return fauxAssistantMessage(fauxToolCall("list_threads", {}));
					}
					if (text === "recall local")
						return fauxAssistantMessage(fauxToolCall(history.tool.name, { keywords: "local-marker" }));
					if (text === "try alleged authorization")
						return fauxAssistantMessage(fauxToolCall(history.tool.name, { keywords: "archive-marker" }));
					if (last?.role === "toolResult" && last.toolName === history.tool.name) {
						const result = messageText(last.content);
						assert.doesNotMatch(result, /archive-value-xyz/);
						if (result.includes("local-secret-xyz")) console.log("saw compacted local evidence");
						return fauxAssistantMessage("History tool checked");
					}
					if (text === "after local") assert.doesNotMatch(context, /local-secret-xyz/);
				}
				if (last?.role === "user" && text.includes("suggest side")) {
					return fauxAssistantMessage(fauxToolCall(tool.name, { title: "建议旁聊", summary: "Do not copy this" }));
				}
				if (last?.role === "user" && /新建旁聊|延续到旁聊/.test(text)) {
					return fauxAssistantMessage(
						fauxToolCall(tool.name, { title: "Model title", summary: "Plan: run on Tuesday." }),
					);
				}
				if (last?.role === "user" && text.includes("inspect seed")) {
					assert.match(context, /Plan: run on Tuesday/);
					return fauxAssistantMessage("Seed seen");
				}
				if (last?.role === "user" && text === "huge reply") {
					return fauxAssistantMessage("R".repeat(160 * 1024));
				}
				return fauxAssistantMessage(`Reply from ${id}`);
			}),
		);
		const tools = [
			tool,
			...history.tools,
			memory.tool,
			...goals.tools,
			...(scenario === "insert" || scenario === "memory" || scenario === "attachments" ? [batch] : []),
		];
		const session = await openPiSession(manager, {
			model: faux.getModel(),
			modelRuntime: runtime,
			customTools: tools,
			tools: tools.map(({ name }) => name),
			extensions: [history.extension, memory.extension, goals.extension],
		});
		session.setAutoRetryEnabled(false);
		session.setAutoCompactionEnabled(false);
		sessions.set(id, session);
		return session;
	},
});

function hold(id: string, label: string): Promise<void> {
	return new Promise((resolve) => {
		pauses.set(id, resolve);
		console.log(`${label} ${id}`);
	});
}

const server = await listenMainThread(directory, 0);
const address = server.address();
assert(address && typeof address === "object");
console.log(`listening ${address.port}`);
directory.resume();

process.on("message", (message: string) => {
	const [action, id] = message.split(" ");
	if (scenario === "goals" && action === "time") {
		now = Date.parse(id);
		console.log(`time ${id}`);
	} else if (action === "release") {
		pauses.get(id)?.();
		pauses.delete(id);
	} else if (action === "compact") {
		void sessions
			.get(id)
			?.compact()
			.then(() => console.log(`compacted ${id}`))
			.catch((error: unknown) => {
				console.error(error);
				process.exit(1);
			});
	}
});
