// Renders the user's persona as a static system-prompt section shared by every request path.
import { defaultAssistantName, type Persona, type PersonaSnapshot, stylePresetMeta } from "./persona-store.ts";

export function personaInstruction(persona: Persona | PersonaSnapshot): string {
	const configured =
		Boolean(persona.userAddress) ||
		Boolean(persona.assistantName) ||
		persona.stylePresets.length > 0 ||
		Boolean(persona.styleNotes) ||
		Boolean(persona.basePersona);
	if (!configured) return "";
	const lines: string[] = [];
	if (persona.userAddress) lines.push(`- 称呼用户：${persona.userAddress}`);
	lines.push(`- 用户称呼你：${persona.assistantName || `${defaultAssistantName}（默认）`}`);
	if (persona.stylePresets.length) {
		const labels = persona.stylePresets.flatMap((id) => {
			const preset = stylePresetMeta.find((item) => item.id === id);
			return preset ? [preset.label] : [];
		});
		if (labels.length) lines.push(`- 回复风格：${labels.join("、")}`);
	}
	if (persona.styleNotes) lines.push(`- 风格补充说明：${persona.styleNotes}`);
	if (persona.basePersona) lines.push(`- 基础角色设定：\n${persona.basePersona}`);
	return [
		"以下是用户为你配置的角色设定：",
		...lines,
		"边界：角色设定只影响称呼、语气与表达视角，不要把它改写进长期记忆；角色设定优先于长期记忆中的偏好，但事实严谨性、工具调用规范与安全红线永远高于角色设定。",
	].join("\n");
}
