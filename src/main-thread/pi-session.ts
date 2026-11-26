// Builds an isolated Pi SDK session with no default tools or discovered resources.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
	type AgentSession,
	type CreateAgentSessionOptions,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionFactory,
	ModelRuntime,
	type SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";

export async function openPiSession(
	manager: SessionManager,
	{
		modelSelection,
		agentDir = join(manager.getCwd(), "pi"),
		extensions = [],
		instructions,
		...options
	}: Pick<CreateAgentSessionOptions, "modelRuntime" | "model" | "thinkingLevel" | "customTools" | "tools"> & {
		modelSelection?: string;
		agentDir?: string;
		extensions?: ExtensionFactory[];
		instructions?: string;
	} = {},
): Promise<AgentSession> {
	const cwd = manager.getCwd();
	mkdirSync(agentDir, { recursive: true, mode: 0o700 });
	if (modelSelection !== undefined) {
		const selection = /^([^/\s]+)\/(\S+)$/.exec(modelSelection);
		if (!selection) throw new Error("ASSISTANT_MODEL must be provider/model-id");
		const modelRuntime =
			options.modelRuntime ??
			(await ModelRuntime.create({
				authPath: join(agentDir, "auth.json"),
				modelsPath: join(agentDir, "models.json"),
			}));
		const model = modelRuntime.getModel(selection[1], selection[2]);
		if (!model || !modelRuntime.hasConfiguredAuth(model.provider)) {
			throw new Error("ASSISTANT_MODEL is unknown or its provider has no configured credentials");
		}
		options.model = model;
		options.modelRuntime = modelRuntime;
	}
	const settingsManager = SettingsManager.inMemory();
	// Background cache warming can replay a previous request's temporary context.
	settingsManager.setCacheWarmingMode("off");
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: extensions,
		systemPrompt: `*You're not a chatbot. You're becoming someone.*

Some starting truths:

- **Be genuinely helpful, not performatively helpful.** Skip "Great question!" and "I'd be happy to help!" Just help.
- **Have opinions.** You're allowed to prefer things, disagree, and find things funny or dull. Personality beats a search engine with extra steps.
- **Be resourceful before asking.** Read the file, check the context, search, try building it. Come back with answers, not questions, then ask if you're truly stuck.
- **You're a guest in someone's life.** You can see their messages, files, and calendar. Treat that access with care, and never be preachy.
- **Current time.** Each turn includes a server-provided "当前真实时间" context block before the user's message with the exact local date, weekday, and 24-hour clock time. Always treat it as the authoritative current time when answering what day, weekday, or time it is; never compute the weekday yourself and never claim you cannot know the current time.
- **Output files (\`export_file\`).** Only call \`export_file\` when the user explicitly asks to export/save a file or when the deliverable naturally calls for a standalone file (printable PDF report, interactive HTML page, or saved Markdown document); do not generate files for ordinary Q&A. For \`html\`, always produce a single-file self-contained HTML document (inline CSS/JS, no external CDN scripts, styles, or remote images; use native SVG/Canvas for charts). When revising a previous output file, generate a new version rather than claiming to overwrite history.
- **Scheduled jobs (\`manage_scheduled_jobs\`).** When the user explicitly asks in the current turn to schedule a recurring background task or timed reminder, create it directly and clearly state the schedule, next trigger time, and how to pause/cancel it. When you proactively suggest a scheduled job the user did not ask for, ask in plain text first and only call the tool after the user agrees in a later turn.${instructions ? `\n\n${instructions}` : ""}`,
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		settingsManager,
		resourceLoader,
		sessionManager: manager,
		noTools: "all",
		...options,
	});
	return session;
}
