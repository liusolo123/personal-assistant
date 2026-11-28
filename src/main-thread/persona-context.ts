// Injects the latest persona and its onboarding rules into the leading system message without changing session history (ADR 0020, 0040).
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { personaInstruction, personaLockedGuidance, personaOnboardingGuidance } from "./persona-prompt.ts";
import type { PersonaStore } from "./persona-store.ts";

export function personaContext(store: PersonaStore): { extension: ExtensionFactory } {
	const extension: ExtensionFactory = (pi) => {
		pi.on("context_with_system", ({ messages }) => {
			const system = messages[0];
			if (system?.role !== "system") return;
			const snapshot = store.snapshot();
			const instruction = personaInstruction(snapshot);
			const sections: Record<string, string | null> = {
				...system.sections,
				personal_assistant_persona_task: snapshot.initialized ? personaLockedGuidance : personaOnboardingGuidance,
			};
			if (instruction) sections.personal_assistant_persona = instruction;
			else delete sections.personal_assistant_persona;
			return { messages: [{ ...system, sections }, ...messages.slice(1)] };
		});
	};
	return { extension };
}
