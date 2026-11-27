// Loads realtime voice configuration and cloud credentials from environment variables (ADR 0039).
import {
	AliyunAsrProvider,
	defaultAliyunAsrModel,
	defaultAliyunAsrUrl,
	defaultVolcengineResourceId,
	defaultVolcengineTtsUrl,
	defaultVolcengineVoice,
	VolcengineTtsProvider,
} from "./voice-providers.ts";
import { SpeechSanitizerChunker } from "./voice-speech.ts";
import type { VoiceOption, VoiceRuntime } from "./voice-types.ts";

const defaultVoiceLabel = "小何 2.0";

export function configuredVoice(env: NodeJS.ProcessEnv): VoiceRuntime | undefined {
	if (env.ASSISTANT_VOICE_ENABLED !== "1") return undefined;

	const asrProvider = (env.ASSISTANT_VOICE_ASR_PROVIDER ?? "aliyun").trim().toLowerCase();
	const ttsProvider = (env.ASSISTANT_VOICE_TTS_PROVIDER ?? "volcengine").trim().toLowerCase();
	if (asrProvider !== "aliyun" || ttsProvider !== "volcengine") return undefined;

	const aliyunApiKey = env.ASSISTANT_VOICE_ALIYUN_API_KEY?.trim();
	const volcApiKey = env.ASSISTANT_VOICE_VOLC_API_KEY?.trim();
	const volcAppKey = env.ASSISTANT_VOICE_VOLC_APP_KEY?.trim();
	const volcAccessKey = env.ASSISTANT_VOICE_VOLC_ACCESS_KEY?.trim();
	const hasVolcAuth = Boolean(volcApiKey) || (Boolean(volcAppKey) && Boolean(volcAccessKey));
	if (!aliyunApiKey || !hasVolcAuth) return undefined;

	const defaultVoice = env.ASSISTANT_VOICE_DEFAULT_VOICE?.trim() || defaultVolcengineVoice;
	const voices = parseVoices(env.ASSISTANT_VOICE_VOICES, defaultVoice);
	const defaultSpeechRate = parseSpeechRate(env.ASSISTANT_VOICE_SPEECH_RATE);

	const asr = new AliyunAsrProvider({
		apiKey: aliyunApiKey,
		url: env.ASSISTANT_VOICE_ALIYUN_ASR_URL?.trim() || defaultAliyunAsrUrl,
		model: env.ASSISTANT_VOICE_ALIYUN_ASR_MODEL?.trim() || defaultAliyunAsrModel,
		vocabularyId: env.ASSISTANT_VOICE_ALIYUN_VOCABULARY_ID?.trim() || undefined,
	});

	const tts = new VolcengineTtsProvider({
		...(volcApiKey ? { apiKey: volcApiKey } : { appKey: volcAppKey, accessKey: volcAccessKey }),
		resourceId: env.ASSISTANT_VOICE_VOLC_RESOURCE_ID?.trim() || defaultVolcengineResourceId,
		url: env.ASSISTANT_VOICE_VOLC_TTS_URL?.trim() || defaultVolcengineTtsUrl,
	});

	return {
		enabled: true,
		defaultVoice,
		...(defaultSpeechRate !== undefined ? { defaultSpeechRate } : {}),
		voices,
		asr,
		tts,
		createChunker: () => new SpeechSanitizerChunker(),
	};
}

function parseVoices(raw: string | undefined, defaultVoice: string): VoiceOption[] {
	const result: VoiceOption[] = [];
	const seen = new Set<string>();
	const add = (id: string, label: string) => {
		const cleanId = id.trim();
		const cleanLabel = label.trim() || cleanId;
		if (!cleanId || seen.has(cleanId)) return;
		seen.add(cleanId);
		result.push({ id: cleanId, label: cleanLabel });
	};

	const trimmed = raw?.trim();
	if (trimmed) {
		if (trimmed.startsWith("[")) {
			try {
				const parsed = JSON.parse(trimmed) as unknown;
				if (Array.isArray(parsed)) {
					for (const item of parsed) {
						if (
							item &&
							typeof item === "object" &&
							"id" in item &&
							typeof item.id === "string" &&
							"label" in item &&
							typeof item.label === "string"
						) {
							add(item.id, item.label);
						}
					}
				}
			} catch {
				// Fall back to default voice if JSON is malformed.
			}
		} else {
			for (const entry of trimmed.split(",")) {
				const idx = entry.indexOf(":");
				if (idx > 0) add(entry.slice(0, idx), entry.slice(idx + 1));
				else add(entry, entry);
			}
		}
	}

	if (!seen.has(defaultVoice)) {
		result.unshift({
			id: defaultVoice,
			label: defaultVoice === defaultVolcengineVoice ? defaultVoiceLabel : defaultVoice,
		});
	}
	return result;
}

function parseSpeechRate(raw: string | undefined): number | undefined {
	if (!raw?.trim()) return undefined;
	const value = Number(raw.trim());
	if (!Number.isFinite(value) || value < 0.5 || value > 2.0) return undefined;
	return value;
}
