// Marks a test account as already onboarded so feature tests never receive the one-time persona guide (ADR 0040).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function markPersonaInitialized(dir: string): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "persona.json"),
		`${JSON.stringify({ initialized: true, version: 1, updatedAt: 0, onboardingPromptedAt: 0 })}\n`,
		{ mode: 0o600 },
	);
}
