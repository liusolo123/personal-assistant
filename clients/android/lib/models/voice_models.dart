class VoiceOption {
  const VoiceOption({
    required this.id,
    required this.label,
  });

  final String id;
  final String label;

  factory VoiceOption.fromJson(Map<String, dynamic> json) {
    return VoiceOption(
      id: json['id'] as String? ?? '',
      label: json['label'] as String? ?? '',
    );
  }
}

class VoiceStatus {
  const VoiceStatus({
    this.enabled = false,
    this.defaultVoice,
    this.voices = const [],
  });

  final bool enabled;
  final String? defaultVoice;
  final List<VoiceOption> voices;

  factory VoiceStatus.fromJson(Map<String, dynamic> json) {
    final rawVoices = json['voices'];
    final voices = rawVoices is List
        ? rawVoices
            .whereType<Map<String, dynamic>>()
            .map(VoiceOption.fromJson)
            .where((v) => v.id.isNotEmpty)
            .toList(growable: false)
        : const <VoiceOption>[];
    final defaultVoice = json['defaultVoice'] as String?;
    return VoiceStatus(
      enabled: json['enabled'] as bool? ?? false,
      defaultVoice:
          defaultVoice != null && defaultVoice.isNotEmpty ? defaultVoice : null,
      voices: voices,
    );
  }
}

enum VoiceCallPhase {
  idle,
  connecting,
  reconnecting,
  listening,
  thinking,
  speaking,
  ended,
  error,
}

enum VoiceHapticType {
  listening,
  interrupt,
  hangup,
}

enum VoiceSpeakerRole { user, assistant }

class VoiceTranscriptEntry {
  const VoiceTranscriptEntry({
    required this.role,
    required this.text,
    this.turnId,
    this.interrupted = false,
  });

  final VoiceSpeakerRole role;
  final String text;
  final String? turnId;
  final bool interrupted;
}
