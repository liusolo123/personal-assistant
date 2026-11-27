// Shared types for full-duplex realtime voice calls, cloud providers, and client WebSocket protocol (ADR 0039).

export const voiceSampleRate = 16_000;

export type VoiceOption = {
	id: string;
	label: string;
};

export type VoiceStatus = {
	enabled: boolean;
	defaultVoice: string | null;
	voices: VoiceOption[];
};

export type AsrContextTurn = {
	role: "user" | "assistant";
	text: string;
};

export type AsrCallbacks = {
	onPartial: (text: string) => void;
	onFinal: (text: string) => void;
	onError: (error: Error) => void;
};

export type AsrSession = {
	sendAudio: (pcm: Uint8Array) => void;
	finish: () => Promise<void>;
	abort: () => void;
	close: () => Promise<void>;
};

export type AsrProvider = {
	openSession: (options: {
		sampleRate: number;
		context?: AsrContextTurn[];
		callbacks: AsrCallbacks;
	}) => Promise<AsrSession>;
};

export type TtsTurnCallbacks = {
	onAudio: (pcm: Uint8Array) => void;
	onDone: () => void;
	onError: (error: Error) => void;
};

export type TtsTurnSession = {
	pushText: (text: string) => void;
	finishText: () => void;
	cancel: () => Promise<void>;
};

export type TtsConnection = {
	startTurn: (options: {
		voice: string;
		speechRate?: number;
		sampleRate: number;
		callbacks: TtsTurnCallbacks;
	}) => Promise<TtsTurnSession>;
	close: () => Promise<void>;
};

export type TtsProvider = {
	connect: () => Promise<TtsConnection>;
};

export type SpeechChunker = {
	push: (delta: string) => string[];
	flush: () => string[];
};

export type VoiceRuntime = {
	enabled: boolean;
	defaultVoice: string;
	defaultSpeechRate?: number;
	voices: VoiceOption[];
	asr: AsrProvider;
	tts: TtsProvider;
	createChunker?: () => SpeechChunker;
	heartbeatIntervalMs?: number;
	heartbeatTimeoutMs?: number;
	slowToolTransitionMs?: number;
	maxAudioFrameBytes?: number;
	now?: () => number;
};

export type VoiceCallState = "listening" | "thinking" | "speaking";

export type ClientVoiceMessage =
	| { type: "start"; voice?: string; speechRate?: number }
	| { type: "speech_start" }
	| { type: "speech_end" }
	| { type: "interrupt"; reason?: "barge_in" | "manual" }
	| { type: "stop" };

export type ServerVoiceMessage =
	| {
			type: "ready";
			threadId: string;
			voice: string;
			sampleRate: number;
			threadBusy: boolean;
			activeRequestId: string | null;
	  }
	| { type: "state"; state: VoiceCallState }
	| { type: "asr_partial"; text: string }
	| { type: "asr_final"; text: string; turnId: string; requestId: string }
	| { type: "assistant_activity"; turnId: string; requestId: string; label: string | null }
	| { type: "assistant_delta"; turnId: string; requestId: string; text: string }
	| { type: "tts_start"; turnId: string; requestId: string; sampleRate: number }
	| { type: "tts_end"; turnId: string; requestId: string; interrupted: boolean }
	| {
			type: "turn_done";
			turnId: string;
			requestId: string;
			status: "completed" | "interrupted" | "failed";
			error?: string;
	  }
	| { type: "error"; code: string; message: string; recoverable: boolean };
