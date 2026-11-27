import 'package:flutter/services.dart';

enum VoiceAudioEventType {
  audioFrame,
  speechStart,
  speechEnd,
  level,
  routeChanged,
  audioFocusLost,
  error,
}

class VoiceAudioEvent {
  const VoiceAudioEvent._({
    required this.type,
    this.pcm,
    this.bargeIn = false,
    this.level = 0.0,
    this.route,
    this.externalAvailable = false,
    this.message,
  });

  const VoiceAudioEvent.audioFrame(Uint8List pcm)
    : this._(type: VoiceAudioEventType.audioFrame, pcm: pcm);

  const VoiceAudioEvent.speechStart({bool bargeIn = false})
    : this._(type: VoiceAudioEventType.speechStart, bargeIn: bargeIn);

  const VoiceAudioEvent.speechEnd()
    : this._(type: VoiceAudioEventType.speechEnd);

  const VoiceAudioEvent.level(double level)
    : this._(type: VoiceAudioEventType.level, level: level);

  const VoiceAudioEvent.routeChanged({
    required String route,
    bool externalAvailable = false,
  }) : this._(
         type: VoiceAudioEventType.routeChanged,
         route: route,
         externalAvailable: externalAvailable,
       );

  const VoiceAudioEvent.audioFocusLost()
    : this._(type: VoiceAudioEventType.audioFocusLost);

  const VoiceAudioEvent.error(String message)
    : this._(type: VoiceAudioEventType.error, message: message);

  final VoiceAudioEventType type;
  final Uint8List? pcm;
  final bool bargeIn;
  final double level;
  final String? route;
  final bool externalAvailable;
  final String? message;

  static VoiceAudioEvent? fromMap(Map<Object?, Object?> map) {
    final type = map['type'] as String?;
    switch (type) {
      case 'audio_frame':
        final raw = map['pcm'];
        if (raw is Uint8List && raw.isNotEmpty) {
          return VoiceAudioEvent.audioFrame(raw);
        }
        return null;
      case 'speech_start':
        return VoiceAudioEvent.speechStart(
          bargeIn: map['bargeIn'] as bool? ?? false,
        );
      case 'speech_end':
        return const VoiceAudioEvent.speechEnd();
      case 'level':
        final value = (map['value'] as num?)?.toDouble() ?? 0.0;
        return VoiceAudioEvent.level(value.clamp(0.0, 1.0));
      case 'route_changed':
        final route = map['route'] as String?;
        if (route == null || route.isEmpty) return null;
        return VoiceAudioEvent.routeChanged(
          route: route,
          externalAvailable: map['externalAvailable'] as bool? ?? false,
        );
      case 'audio_focus_lost':
        return const VoiceAudioEvent.audioFocusLost();
      case 'error':
        return VoiceAudioEvent.error(
          map['message'] as String? ?? '音频设备异常。',
        );
      default:
        return null;
    }
  }
}

abstract class VoiceAudioBridge {
  Future<bool> hasRecordPermission();
  Future<bool> requestRecordPermission();
  Future<void> start({required bool speakerphone});
  Future<void> stop();
  Future<void> setMuted(bool muted);
  Future<void> setSpeakerphone(bool enabled);
  Future<void> setAssistantSpeaking(bool speaking);
  Future<void> flushPlayback();
  Future<void> feedPlaybackAudio(Uint8List pcm);
  Future<void> setKeepScreenOn(bool enabled);
  Stream<VoiceAudioEvent> events();
}

class PlatformVoiceAudioBridge implements VoiceAudioBridge {
  const PlatformVoiceAudioBridge();

  static const MethodChannel _method =
      MethodChannel('top.liusolo.assistant/voice_audio');
  static const EventChannel _events =
      EventChannel('top.liusolo.assistant/voice_audio_events');

  @override
  Future<bool> hasRecordPermission() async {
    try {
      return await _method.invokeMethod<bool>('hasRecordPermission') ?? false;
    } on MissingPluginException {
      return false;
    }
  }

  @override
  Future<bool> requestRecordPermission() async {
    try {
      return await _method.invokeMethod<bool>('requestRecordPermission') ??
          false;
    } on MissingPluginException {
      return false;
    }
  }

  @override
  Future<void> start({required bool speakerphone}) async {
    await _method.invokeMethod<void>('start', {
      'speakerphone': speakerphone,
    });
  }

  @override
  Future<void> stop() async {
    try {
      await _method.invokeMethod<void>('stop');
    } on MissingPluginException {
      // Ignore in test environment.
    }
  }

  @override
  Future<void> setMuted(bool muted) async {
    try {
      await _method.invokeMethod<void>('setMuted', {'muted': muted});
    } on MissingPluginException {
      // Ignore in test environment.
    }
  }

  @override
  Future<void> setSpeakerphone(bool enabled) async {
    try {
      await _method.invokeMethod<void>('setSpeakerphone', {'enabled': enabled});
    } on MissingPluginException {
      // Ignore in test environment.
    }
  }

  @override
  Future<void> setAssistantSpeaking(bool speaking) async {
    try {
      await _method.invokeMethod<void>('setAssistantSpeaking', {
        'speaking': speaking,
      });
    } on MissingPluginException {
      // Ignore in test environment.
    }
  }

  @override
  Future<void> flushPlayback() async {
    try {
      await _method.invokeMethod<void>('flushPlayback');
    } on MissingPluginException {
      // Ignore in test environment.
    }
  }

  @override
  Future<void> feedPlaybackAudio(Uint8List pcm) async {
    try {
      await _method.invokeMethod<void>('feedPlaybackAudio', {'pcm': pcm});
    } on MissingPluginException {
      // Ignore in test environment.
    }
  }

  @override
  Future<void> setKeepScreenOn(bool enabled) async {
    try {
      await _method.invokeMethod<void>('setKeepScreenOn', {'enabled': enabled});
    } on MissingPluginException {
      // Ignore in test environment.
    }
  }

  @override
  Stream<VoiceAudioEvent> events() {
    try {
      return _events
          .receiveBroadcastStream()
          .where((event) => event is Map<Object?, Object?>)
          .map((event) => VoiceAudioEvent.fromMap(event as Map<Object?, Object?>))
          .where((event) => event != null)
          .cast<VoiceAudioEvent>();
    } on MissingPluginException {
      return const Stream.empty();
    }
  }
}
