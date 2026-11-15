// Resets a data directory to the seed state, for the reset command and the loopback-only dev endpoint.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { systemClock } from "../clock.ts";
import { UPLOADS_DIR } from "../uploads.ts";
import { openDatabase } from "./database.ts";
import { Store } from "./store.ts";
import type { State } from "./types.ts";

/** Clears the state database back to its seed and removes uploaded files; a running gateway keeps its own connection. */
export function resetDataDir(dataDir: string): State {
	rmSync(join(dataDir, UPLOADS_DIR), { recursive: true, force: true });
	const database = openDatabase(dataDir);
	try {
		const store = new Store(database, systemClock);
		store.reset();
		return store.snapshot();
	} finally {
		database.close();
	}
}
