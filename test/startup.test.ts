// Gateway startup rules: loopback by default, an explicit opt-in for remote binds and readable failures.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { configFromEnv } from "../src/config.ts";
import { createTestDir } from "./helpers.ts";

const serverEntry = fileURLToPath(new URL("../src/server.ts", import.meta.url));

test("the default configuration binds loopback and stores state under ~/.pi/assistant", () => {
	const result = configFromEnv({});
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.equal(result.config.host, "127.0.0.1");
	assert.equal(result.config.port, 4173);
	assert.equal(result.config.dataDir, join(homedir(), ".pi", "assistant"));
});

test("a non-loopback host needs ASSISTANT_ALLOW_REMOTE=1", () => {
	const refused = configFromEnv({ HOST: "0.0.0.0" });
	assert.equal(refused.ok, false);
	if (!refused.ok) assert.match(refused.reason, /ASSISTANT_ALLOW_REMOTE=1/);

	const allowed = configFromEnv({ HOST: "0.0.0.0", ASSISTANT_ALLOW_REMOTE: "1" });
	assert.equal(allowed.ok, true);
});

test("an invalid port is reported instead of crashing the listener", () => {
	const result = configFromEnv({ PORT: "eighty" });
	assert.equal(result.ok, false);
	if (!result.ok) assert.match(result.reason, /invalid PORT/);
});

test("the process refuses a non-loopback bind before touching the state directory", async (t) => {
	const dataDir = await createTestDir();
	t.after(() => rm(dataDir, { recursive: true, force: true }));

	const child = spawn(process.execPath, [serverEntry], {
		env: { ...process.env, HOST: "0.0.0.0", PORT: "0", ASSISTANT_DATA_DIR: dataDir },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		stdout += chunk;
	});
	child.stderr.on("data", (chunk: string) => {
		stderr += chunk;
	});

	const [code] = await once(child, "close");
	assert.equal(code, 1);
	assert.match(stderr, /not a loopback address/);
	assert.equal(stdout.includes("listening"), false);
	assert.equal(existsSync(join(dataDir, "state.db")), false);
});
