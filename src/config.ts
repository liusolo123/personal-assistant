// Runtime configuration for the local assistant gateway: bind address, data directory and scripted delays.
import { homedir } from "node:os";
import { join } from "node:path";

export type Delays = {
	/** Milliseconds before the first streamed chunk of a scripted reply. */
	reply: number;
	/** Milliseconds between streamed chunks. */
	delta: number;
	/** Milliseconds between a build message and its approval request. */
	approval: number;
};

export type GatewayConfig = {
	host: string;
	port: number;
	dataDir: string;
	delays: Delays;
};

export type ConfigResult = { ok: true; config: GatewayConfig } | { ok: false; reason: string };

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 4173;
export const DEFAULT_DELAYS: Delays = { reply: 360, delta: 150, approval: 4000 };

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/** True for the addresses a local-only demo may bind. */
export function isLoopbackHost(host: string): boolean {
	return LOOPBACK_HOSTS.has(host) || host.startsWith("127.");
}

/** True for a socket peer on the loopback interface, including IPv4-mapped IPv6. */
export function isLoopbackAddress(address: string | undefined): boolean {
	if (address === undefined) return false;
	return address === "::1" || address.startsWith("127.") || address.startsWith("::ffff:127.");
}

/** Reads gateway configuration from environment variables, refusing a non-loopback bind by default. */
export function configFromEnv(env: Record<string, string | undefined>): ConfigResult {
	const host = env.HOST ?? DEFAULT_HOST;
	const allowRemote = env.ASSISTANT_ALLOW_REMOTE === "1";
	if (!isLoopbackHost(host) && !allowRemote) {
		return {
			ok: false,
			reason: `refusing to bind ${host}: not a loopback address. Set ASSISTANT_ALLOW_REMOTE=1 to allow remote access.`,
		};
	}

	const rawPort = env.PORT ?? String(DEFAULT_PORT);
	const port = Number(rawPort);
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		return { ok: false, reason: `invalid PORT ${JSON.stringify(rawPort)}: expected an integer from 0 to 65535.` };
	}

	return {
		ok: true,
		config: {
			host,
			port,
			dataDir: env.ASSISTANT_DATA_DIR ?? join(homedir(), ".pi", "assistant"),
			delays: { ...DEFAULT_DELAYS },
		},
	};
}
