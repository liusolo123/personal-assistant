// Injects the latest persona into the leading system message without changing session history (ADR 0020, 0040).
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { personaInstruction } from "./persona-prompt.ts";
import type { PersonaStore } from "./persona-store.ts";

export function personaContext(store: PersonaStore): { extension: ExtensionFactory } {
	const extension: ExtensionFactory = (pi) => {
		pi.on("context_with_system", ({ messages }) => {
			const system = messages[0];
			if (system?.role !== "system") return;
			const instruction = personaInstruction(store.snapshot());
			const sections = { ...system.sections };
			if (instruction) sections.personal_assistant_persona = instruction;
			else delete sections.personal_assistant_persona;
			return { messages: [{ ...system, sections }, ...messages.slice(1)] };
		});
	};
	return { extension };
}
