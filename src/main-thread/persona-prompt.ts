// Renders the user's persona and the onboarding rules as static system-prompt sections shared by every request path.
import { defaultAssistantName, type Persona, type PersonaSnapshot, stylePresetMeta } from "./persona-store.ts";

export const personaOnboardingText = [
	"你好，我是你的个人助理 Clio。你还没有为我配置角色设定，现在可以顺手告诉我：",
	"1. 你希望我怎么称呼你；",
	"2. 你想怎么称呼我（不说就默认叫 Clio）；",
	"3. 你喜欢什么样的回复风格（简洁直接、温暖陪伴、专业严谨、轻松幽默、理性克制，最多选三个）；",
	"4. 你希望我保持的基础角色设定，比如身份定位、沟通原则、擅长的视角。",
	"把想法直接告诉我，我会整理成一份草案，等你确认后生效。暂时不想设置也没关系，之后可以点右上角的角色设定按钮手动填写。",
].join("\n");

export const personaOnboardingGuidance =
	"该用户的角色设定尚未初始化。若用户正在回复初次引导或表达想定制称呼与风格，先用自然对话问清四项：对用户的称呼、助理的称呼、回复风格与语气、基础角色设定；信息足够后调用 submit_persona_draft 提交草案，并明确告诉用户需要点击卡片上的「确认保存」才会生效，绝不能声称已经保存。若用户表示保持默认，调用 submit_persona_draft 并传 keepDefault=true。不要主动把称呼或人设写进长期记忆。";

export const personaLockedGuidance =
	"该用户的角色设定已经确认并锁定，不要调用或尝试任何修改角色设定的工具。若用户要求修改称呼、语气或人设，礼貌说明只能在界面右上角的角色设定面板中手动修改，不要假装已经改好。称呼与核心角色设定不写入长期记忆。";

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
