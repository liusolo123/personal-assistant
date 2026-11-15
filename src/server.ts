// Starts the assistant gateway from environment configuration; a non-loopback bind needs an explicit opt-in.
import { configFromEnv, isLoopbackHost } from "./config.ts";
import { createGateway, type Gateway } from "./gateway.ts";
import { reasonOf } from "./state/database.ts";

const resolved = configFromEnv(process.env);
if (!resolved.ok) {
	console.error(`assistant: ${resolved.reason}`);
	process.exit(1);
}

const { config } = resolved;
let gateway: Gateway;
try {
	gateway = createGateway(config);
} catch (error) {
	console.error(`assistant: ${reasonOf(error)}`);
	process.exit(1);
}

let url: string;
try {
	({ url } = await gateway.start());
} catch (error) {
	console.error(`assistant: cannot listen on ${config.host}:${config.port}: ${reasonOf(error)}`);
	process.exit(1);
}

console.log(`assistant: listening on ${url}`);
console.log(`assistant: state in ${config.dataDir}`);
if (!isLoopbackHost(config.host)) {
	console.warn(`assistant: bound to ${config.host}; ASSISTANT_ALLOW_REMOTE=1 disabled the loopback guard.`);
}

const shutdown = (): void => {
	void gateway.close().then(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
