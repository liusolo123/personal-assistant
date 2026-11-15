// Resets the demo state of the configured data directory: `npm run reset`.
// A running gateway is reset through its loopback-only endpoint so its pending scripted replies are cancelled first.
import { configFromEnv, isLoopbackHost } from "../src/config.ts";
import { reasonOf } from "../src/state/database.ts";
import { resetDataDir } from "../src/state/reset.ts";

const resolved = configFromEnv(process.env);
if (!resolved.ok) {
	console.error(`assistant: ${resolved.reason}`);
	process.exit(1);
}

const { config } = resolved;
const urlHost = config.host.includes(":") ? `[${config.host}]` : config.host;
const endpoint = `http://${urlHost}:${config.port}/api/dev/reset`;

try {
	const response = await fetch(endpoint, { method: "POST" });
	if (!response.ok) {
		console.error(`assistant: reset endpoint answered ${response.status}`);
		process.exit(1);
	}
	const state = (await response.json()) as { threads: unknown[]; messages: unknown[] };
	console.log(
		`assistant: reset the running gateway (${state.threads.length} thread, ${state.messages.length} message)`,
	);
} catch (error) {
	// The gateway is not running (or not reachable on the configured port); reset its files directly.
	try {
		const state = resetDataDir(config.dataDir);
		console.log(
			`assistant: reset ${config.dataDir} (${state.threads.length} thread, ${state.messages.length} message)`,
		);
	} catch (resetError) {
		console.error(`assistant: ${reasonOf(resetError)}`);
		console.error(`assistant: gateway was not reachable: ${reasonOf(error)}`);
		process.exit(1);
	}
}

if (!isLoopbackHost(config.host)) {
	console.warn(`assistant: reset a remote-bound gateway on ${config.host}`);
}
