import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:assistant/app.dart';
import 'package:assistant/common/cache_db.dart';
import 'package:assistant/common/secure_store.dart';
import 'package:assistant/common/voice_audio_channel.dart';
import 'package:assistant/common/voice_ws_client.dart';
import 'package:assistant/models/auth_session.dart';
import 'package:assistant/models/voice_models.dart';
import 'package:assistant/states/auth_state.dart';
import 'package:assistant/states/chat_state.dart';
import 'package:assistant/states/directory_state.dart';
import 'package:assistant/states/settings_state.dart';
import 'package:assistant/states/voice_call_state.dart';
import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _InMemorySecureStore implements SecureStore {
  AuthSession? _session;
  String? _serverUrl;

  @override
  Future<void> clearSession() async => _session = null;

  @override
  Future<String?> readServerUrl() async => _serverUrl;

  @override
  Future<AuthSession?> readSession() async => _session;

  @override
  Future<void> writeServerUrl(String serverUrl) async => _serverUrl = serverUrl;

  @override
  Future<void> writeSession(AuthSession session) async {
    _session = session;
    _serverUrl = session.serverUrl;
  }
}

class _FakeVoiceAudioBridge implements VoiceAudioBridge {
  _FakeVoiceAudioBridge({this.permissionGranted = true});

  final bool permissionGranted;
  final StreamController<VoiceAudioEvent> eventController =
      StreamController<VoiceAudioEvent>.broadcast();

  bool started = false;
  bool stopped = false;
  bool muted = false;
  bool speakerphone = true;
  bool assistantSpeaking = false;
  bool keepScreenOn = false;
  int flushCount = 0;
  final List<Uint8List> playbackChunks = <Uint8List>[];

  @override
  Future<bool> hasRecordPermission() async => permissionGranted;

  @override
  Future<bool> requestRecordPermission() async => permissionGranted;

  @override
  Future<void> start({required bool speakerphone}) async {
    started = true;
    stopped = false;
    this.speakerphone = speakerphone;
  }

  @override
  Future<void> stop() async {
    started = false;
    stopped = true;
  }

  @override
  Future<void> setMuted(bool muted) async {
    this.muted = muted;
  }

  @override
  Future<void> setSpeakerphone(bool enabled) async {
    speakerphone = enabled;
  }

  @override
  Future<void> setAssistantSpeaking(bool speaking) async {
    assistantSpeaking = speaking;
  }

  @override
  Future<void> flushPlayback() async {
    flushCount++;
  }

  @override
  Future<void> feedPlaybackAudio(Uint8List pcm) async {
    playbackChunks.add(pcm);
  }

  @override
  Future<void> setKeepScreenOn(bool enabled) async {
    keepScreenOn = enabled;
  }

  @override
  Stream<VoiceAudioEvent> events() => eventController.stream;

  Future<void> dispose() => eventController.close();
}

class _FakeVoiceWsConnection implements VoiceWsConnection {
  final StreamController<VoiceWsFrame> frameController =
      StreamController<VoiceWsFrame>.broadcast();
  final Completer<void> _doneCompleter = Completer<void>();

  final List<Map<String, dynamic>> sentJson = <Map<String, dynamic>>[];
  final List<Uint8List> sentBinary = <Uint8List>[];
  bool closed = false;
  int? _closeCode;
  String? _closeReason;

  void emitServerJson(Map<String, dynamic> payload) {
    if (!frameController.isClosed) {
      frameController.add(VoiceWsFrame.text(jsonEncode(payload)));
    }
  }

  void emitServerAudio(Uint8List pcm) {
    if (!frameController.isClosed) {
      frameController.add(VoiceWsFrame.binary(pcm));
    }
  }

  @override
  Stream<VoiceWsFrame> get frames => frameController.stream;

  @override
  Future<void> get done => _doneCompleter.future;

  @override
  int? get closeCode => _closeCode;

  @override
  String? get closeReason => _closeReason;

  @override
  void sendJson(Map<String, dynamic> payload) {
    sentJson.add(payload);
  }

  @override
  void sendBinary(Uint8List data) {
    sentBinary.add(data);
  }

  @override
  Future<void> close([int code = 1000, String reason = '']) async {
    if (closed) return;
    closed = true;
    _closeCode = code;
    _closeReason = reason;
    if (!frameController.isClosed) {
      await frameController.close();
    }
    if (!_doneCompleter.isCompleted) {
      _doneCompleter.complete();
    }
  }
}

class _FakeAdapter implements HttpClientAdapter {
  _FakeAdapter(this.handler);

  final ResponseBody Function(RequestOptions options) handler;

  @override
  void close({bool force = false}) {}

  @override
  Future<ResponseBody> fetch(
    RequestOptions options,
    Stream<Uint8List>? requestStream,
    Future<void>? cancelFuture,
  ) async =>
      handler(options);
}

ResponseBody _json(Object body, {int status = 200}) {
  return ResponseBody.fromString(
    jsonEncode(body),
    status,
    headers: const {
      Headers.contentTypeHeader: ['application/json; charset=utf-8'],
    },
  );
}

Future<AuthState> _createAuthenticatedState({Dio? dio}) async {
  final store = _InMemorySecureStore();
  await store.writeSession(
    const AuthSession(
      serverUrl: 'https://chat.liusolo.top',
      token: 'tok_voice_test_123456789012345678901234567890',
      username: 'assistant',
      deviceId: 'dev-1',
      deviceName: 'Xiaomi 13',
    ),
  );
  final auth = AuthState(store: store, dio: dio);
  await auth.restore();
  return auth;
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
  });

  group('VoiceCallState', () {
    test('fails cleanly without connecting when mic permission is denied',
        () async {
      final auth = await _createAuthenticatedState();
      final audio = _FakeVoiceAudioBridge(permissionGranted: false);
      var connectCalled = false;

      final state = VoiceCallState(
        authState: auth,
        audioBridge: audio,
        wsConnector: ({required uri, required headers}) async {
          connectCalled = true;
          return _FakeVoiceWsConnection();
        },
      );

      await state.startCall(threadId: 'main', threadTitle: '主会话');

      expect(connectCalled, isFalse);
      expect(state.phase, VoiceCallPhase.error);
      expect(state.errorMessage, contains('麦克风权限'));
      expect(audio.started, isFalse);

      state.dispose();
      await audio.dispose();
    });

    test('runs full voice turn, forwards PCM, and records dual transcripts',
        () async {
      final auth = await _createAuthenticatedState();
      final audio = _FakeVoiceAudioBridge();
      final ws = _FakeVoiceWsConnection();
      Uri? connectedUri;
      Map<String, String>? connectedHeaders;

      final state = VoiceCallState(
        authState: auth,
        audioBridge: audio,
        wsConnector: ({required uri, required headers}) async {
          connectedUri = uri;
          connectedHeaders = headers;
          return ws;
        },
      );

      await state.startCall(
        threadId: 'main',
        threadTitle: '主会话',
        voice: 'zh_female_xiaohe_uranus_bigtts',
      );

      expect(
        connectedUri.toString(),
        'wss://chat.liusolo.top/api/client/v1/voice?threadId=main',
      );
      expect(
        connectedHeaders?['Authorization'],
        'Bearer tok_voice_test_123456789012345678901234567890',
      );
      expect(ws.sentJson.first, {
        'type': 'start',
        'voice': 'zh_female_xiaohe_uranus_bigtts',
      });

      ws.emitServerJson({
        'type': 'ready',
        'threadId': 'main',
        'voice': 'zh_female_xiaohe_uranus_bigtts',
        'sampleRate': 16000,
        'threadBusy': false,
        'activeRequestId': null,
      });
      await Future<void>.delayed(Duration.zero);

      expect(state.phase, VoiceCallPhase.listening);
      expect(audio.started, isTrue);

      // User speaks.
      final upPcm = Uint8List.fromList(List<int>.filled(3200, 7));
      audio.eventController.add(const VoiceAudioEvent.speechStart());
      audio.eventController.add(VoiceAudioEvent.audioFrame(upPcm));
      audio.eventController.add(const VoiceAudioEvent.level(0.62));
      audio.eventController.add(const VoiceAudioEvent.speechEnd());
      await Future<void>.delayed(Duration.zero);

      expect(ws.sentJson.map((m) => m['type']).toList(), [
        'start',
        'speech_start',
        'speech_end',
      ]);
      expect(ws.sentBinary, hasLength(1));
      expect(state.audioLevel, closeTo(0.62, 0.001));

      // ASR partial -> final -> tool activity -> assistant delta -> TTS audio -> done.
      ws.emitServerJson({'type': 'asr_partial', 'text': '今天天气'});
      await Future<void>.delayed(Duration.zero);
      expect(state.liveUserText, '今天天气');

      ws.emitServerJson({
        'type': 'asr_final',
        'text': '今天天气怎么样',
        'turnId': 'turn-1',
        'requestId': 'voice-turn-1',
      });
      ws.emitServerJson({'type': 'state', 'state': 'thinking'});
      ws.emitServerJson({
        'type': 'assistant_activity',
        'turnId': 'turn-1',
        'requestId': 'voice-turn-1',
        'label': '正在搜索网页',
      });
      await Future<void>.delayed(Duration.zero);

      expect(state.phase, VoiceCallPhase.thinking);
      expect(state.activityLabel, '正在搜索网页');
      expect(state.transcripts, hasLength(1));
      expect(state.transcripts.first.role, VoiceSpeakerRole.user);
      expect(state.transcripts.first.text, '今天天气怎么样');

      ws.emitServerJson({
        'type': 'assistant_delta',
        'turnId': 'turn-1',
        'requestId': 'voice-turn-1',
        'text': '今天晴朗微风，',
      });
      ws.emitServerJson({
        'type': 'assistant_delta',
        'turnId': 'turn-1',
        'requestId': 'voice-turn-1',
        'text': '适合出门跑步。',
      });
      ws.emitServerJson({
        'type': 'tts_start',
        'turnId': 'turn-1',
        'requestId': 'voice-turn-1',
        'sampleRate': 16000,
      });
      final downPcm = Uint8List.fromList([1, 2, 3, 4]);
      ws.emitServerAudio(downPcm);
      await Future<void>.delayed(Duration.zero);

      expect(state.phase, VoiceCallPhase.speaking);
      expect(audio.assistantSpeaking, isTrue);
      expect(state.liveAssistantText, '今天晴朗微风，适合出门跑步。');
      expect(audio.playbackChunks, hasLength(1));
      expect(audio.playbackChunks.first, downPcm);

      ws.emitServerJson({
        'type': 'tts_end',
        'turnId': 'turn-1',
        'requestId': 'voice-turn-1',
        'interrupted': false,
      });
      ws.emitServerJson({
        'type': 'turn_done',
        'turnId': 'turn-1',
        'requestId': 'voice-turn-1',
        'status': 'completed',
      });
      ws.emitServerJson({'type': 'state', 'state': 'listening'});
      await Future<void>.delayed(Duration.zero);

      expect(audio.assistantSpeaking, isFalse);
      expect(state.phase, VoiceCallPhase.listening);
      expect(state.transcripts, hasLength(2));
      expect(state.transcripts[1].role, VoiceSpeakerRole.assistant);
      expect(state.transcripts[1].text, '今天晴朗微风，适合出门跑步。');

      await state.endCall();
      expect(ws.sentJson.last, {'type': 'stop'});
      expect(ws.closed, isTrue);
      expect(audio.stopped, isTrue);

      state.dispose();
      await audio.dispose();
    });

    test('barge-in and manual interrupt flush playback and drop stale PCM',
        () async {
      final auth = await _createAuthenticatedState();
      final audio = _FakeVoiceAudioBridge();
      final ws = _FakeVoiceWsConnection();

      final state = VoiceCallState(
        authState: auth,
        audioBridge: audio,
        wsConnector: ({required uri, required headers}) async => ws,
      );

      await state.startCall(threadId: 'main', threadTitle: '主会话');
      ws.emitServerJson({
        'type': 'ready',
        'threadId': 'main',
        'voice': 'xiaohe',
        'sampleRate': 16000,
        'threadBusy': false,
        'activeRequestId': null,
      });
      ws.emitServerJson({
        'type': 'tts_start',
        'turnId': 't1',
        'requestId': 'voice-t1',
        'sampleRate': 16000,
      });
      await Future<void>.delayed(Duration.zero);

      // Voice barge-in while speaking.
      audio.eventController.add(const VoiceAudioEvent.speechStart(bargeIn: true));
      await Future<void>.delayed(Duration.zero);

      expect(audio.flushCount, 1);
      expect(audio.assistantSpeaking, isFalse);
      expect(state.phase, VoiceCallPhase.listening);
      expect(ws.sentJson.last, {'type': 'speech_start'});

      // Stale in-flight audio before next tts_start must be dropped.
      ws.emitServerAudio(Uint8List.fromList([9, 9, 9, 9]));
      await Future<void>.delayed(Duration.zero);
      expect(audio.playbackChunks, isEmpty);

      // Next turn starts TTS -> audio flows again.
      ws.emitServerJson({
        'type': 'tts_start',
        'turnId': 't2',
        'requestId': 'voice-t2',
        'sampleRate': 16000,
      });
      ws.emitServerAudio(Uint8List.fromList([5, 6, 7, 8]));
      await Future<void>.delayed(Duration.zero);
      expect(audio.playbackChunks, hasLength(1));

      // Manual interrupt.
      await state.manualInterrupt();
      expect(audio.flushCount, 2);
      expect(ws.sentJson.last, {'type': 'interrupt', 'reason': 'manual'});
      expect(state.phase, VoiceCallPhase.listening);

      // Mute prevents sending audio frames; speakerphone toggles routing.
      await state.toggleMute();
      expect(audio.muted, isTrue);
      audio.eventController.add(
        VoiceAudioEvent.audioFrame(Uint8List.fromList([1, 2, 3, 4])),
      );
      await Future<void>.delayed(Duration.zero);
      expect(ws.sentBinary, isEmpty);

      await state.toggleSpeakerphone();
      expect(state.speakerphone, isFalse);
      expect(audio.speakerphone, isFalse);

      // Audio focus loss ends call.
      audio.eventController.add(const VoiceAudioEvent.audioFocusLost());
      await Future<void>.delayed(Duration.zero);
      expect(state.phase, VoiceCallPhase.error);
      expect(audio.stopped, isTrue);

      state.dispose();
      await audio.dispose();
    });

    test('handles busy thread on join: waits cleanly, supports takeover and auto-resume',
        () async {
      final auth = await _createAuthenticatedState();
      final audio = _FakeVoiceAudioBridge();
      final ws = _FakeVoiceWsConnection();
      final haptics = <VoiceHapticType>[];
      var busy = true;

      final state = VoiceCallState(
        authState: auth,
        audioBridge: audio,
        wsConnector: ({required uri, required headers}) async => ws,
        busyPollInterval: const Duration(milliseconds: 25),
        checkThreadBusy: (_) async => busy,
        onHaptic: haptics.add,
      );

      await state.startCall(threadId: 'main', threadTitle: '主会话');
      expect(audio.keepScreenOn, isTrue);

      ws.emitServerJson({
        'type': 'ready',
        'threadId': 'main',
        'voice': 'xiaohe',
        'sampleRate': 16000,
        'threadBusy': true,
        'activeRequestId': 'text-req-1',
      });
      await Future<void>.delayed(Duration.zero);

      // Must NOT silently kill existing request or start capturing mic.
      expect(state.waitingForExistingRequest, isTrue);
      expect(audio.started, isFalse);
      expect(ws.sentJson.where((m) => m['type'] == 'interrupt'), isEmpty);

      // When background text request completes, automatically resumes listening.
      busy = false;
      await Future<void>.delayed(const Duration(milliseconds: 60));
      expect(state.waitingForExistingRequest, isFalse);
      expect(audio.started, isTrue);
      expect(haptics, contains(VoiceHapticType.listening));

      // Test manual takeover on a new busy call.
      final ws2 = _FakeVoiceWsConnection();
      final audio2 = _FakeVoiceAudioBridge();
      final haptics2 = <VoiceHapticType>[];
      final state2 = VoiceCallState(
        authState: auth,
        audioBridge: audio2,
        wsConnector: ({required uri, required headers}) async => ws2,
        busyPollInterval: const Duration(seconds: 10),
        checkThreadBusy: (_) async => true,
        onHaptic: haptics2.add,
      );
      await state2.startCall(threadId: 'main', threadTitle: '主会话');
      ws2.emitServerJson({
        'type': 'ready',
        'threadId': 'main',
        'voice': 'xiaohe',
        'sampleRate': 16000,
        'threadBusy': true,
        'activeRequestId': 'text-req-2',
      });
      await Future<void>.delayed(Duration.zero);
      expect(state2.waitingForExistingRequest, isTrue);

      await state2.takeOverBusyThread();
      expect(state2.waitingForExistingRequest, isFalse);
      expect(ws2.sentJson.last, {'type': 'interrupt', 'reason': 'manual'});
      expect(audio2.started, isTrue);
      expect(haptics2, containsAllInOrder([VoiceHapticType.interrupt, VoiceHapticType.listening]));

      await state.endCall();
      expect(audio.keepScreenOn, isFalse);
      expect(haptics.last, VoiceHapticType.hangup);
      await state2.endCall();

      state.dispose();
      state2.dispose();
      await audio.dispose();
      await audio2.dispose();
    });

    test('auto-hangs up on idle timeout and on background > grace period (resumes within grace)',
        () async {
      final auth = await _createAuthenticatedState();
      final audio = _FakeVoiceAudioBridge();
      final ws = _FakeVoiceWsConnection();

      final state = VoiceCallState(
        authState: auth,
        audioBridge: audio,
        wsConnector: ({required uri, required headers}) async => ws,
        idleTimeout: const Duration(milliseconds: 70),
        backgroundGracePeriod: const Duration(milliseconds: 60),
        onHaptic: (_) {},
      );

      await state.startCall(threadId: 'main', threadTitle: '主会话');
      ws.emitServerJson({
        'type': 'ready',
        'threadId': 'main',
        'voice': 'xiaohe',
        'sampleRate': 16000,
        'threadBusy': false,
        'activeRequestId': null,
      });
      await Future<void>.delayed(Duration.zero);

      // Pause and resume within grace period -> must stay active.
      state.onAppLifecycleChanged(AppLifecycleState.paused);
      await Future<void>.delayed(const Duration(milliseconds: 25));
      state.onAppLifecycleChanged(AppLifecycleState.resumed);
      // Also emit speechStart to keep idle timer alive.
      audio.eventController.add(const VoiceAudioEvent.speechStart());
      await Future<void>.delayed(const Duration(milliseconds: 45));
      expect(state.isActive, isTrue);

      // Now let idle timeout fire.
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(state.phase, VoiceCallPhase.error);
      expect(state.errorMessage, contains('5 分钟'));
      expect(audio.stopped, isTrue);
      expect(audio.keepScreenOn, isFalse);

      // Start second call and test background > grace period.
      final ws2 = _FakeVoiceWsConnection();
      final audio2 = _FakeVoiceAudioBridge();
      final state2 = VoiceCallState(
        authState: auth,
        audioBridge: audio2,
        wsConnector: ({required uri, required headers}) async => ws2,
        idleTimeout: const Duration(seconds: 30),
        backgroundGracePeriod: const Duration(milliseconds: 50),
        onHaptic: (_) {},
      );
      await state2.startCall(threadId: 'main', threadTitle: '主会话');
      ws2.emitServerJson({
        'type': 'ready',
        'threadId': 'main',
        'voice': 'xiaohe',
        'sampleRate': 16000,
        'threadBusy': false,
        'activeRequestId': null,
      });
      await Future<void>.delayed(Duration.zero);

      state2.onAppLifecycleChanged(AppLifecycleState.paused);
      await Future<void>.delayed(const Duration(milliseconds: 80));
      expect(state2.phase, VoiceCallPhase.error);
      expect(state2.errorMessage, contains('后台超过 15 秒'));
      expect(audio2.stopped, isTrue);
      expect(audio2.keepScreenOn, isFalse);

      state.dispose();
      state2.dispose();
      await audio.dispose();
      await audio2.dispose();
    });

    test('auto-reconnects up to 2 times on unexpected drop, pauses mic, and ends gracefully on timeout',
        () async {
      final auth = await _createAuthenticatedState();
      final audio = _FakeVoiceAudioBridge();
      final ws1 = _FakeVoiceWsConnection();
      final ws2 = _FakeVoiceWsConnection();
      var connectCalls = 0;

      final state = VoiceCallState(
        authState: auth,
        audioBridge: audio,
        reconnectWindow: const Duration(seconds: 2),
        maxReconnectAttempts: 2,
        reconnectBaseDelay: const Duration(milliseconds: 25),
        onHaptic: (_) {},
        wsConnector: ({required uri, required headers}) async {
          connectCalls++;
          if (connectCalls == 1) return ws1;
          if (connectCalls == 2) {
            throw const VoiceWsConnectException('temporary drop');
          }
          if (connectCalls == 3) return ws2;
          throw const VoiceWsConnectException('offline');
        },
      );

      await state.startCall(threadId: 'main', threadTitle: '主会话');
      ws1.emitServerJson({
        'type': 'ready',
        'threadId': 'main',
        'voice': 'xiaohe',
        'sampleRate': 16000,
        'threadBusy': false,
        'activeRequestId': null,
      });
      ws1.emitServerJson({
        'type': 'asr_final',
        'text': '已保存的一句话',
        'turnId': 't1',
        'requestId': 'voice-t1',
      });
      await Future<void>.delayed(Duration.zero);

      // Unexpected drop on ws1 -> pauses recording & reconnects (attempt 1 fails, attempt 2 succeeds).
      await ws1.close(1006, 'network lost');
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(state.phase, VoiceCallPhase.reconnecting);
      expect(audio.muted, isTrue);

      await Future<void>.delayed(const Duration(milliseconds: 120));
      expect(connectCalls, 3);
      ws2.emitServerJson({
        'type': 'ready',
        'threadId': 'main',
        'voice': 'xiaohe',
        'sampleRate': 16000,
        'threadBusy': false,
        'activeRequestId': null,
      });
      await Future<void>.delayed(Duration.zero);
      expect(state.phase, VoiceCallPhase.listening);
      expect(audio.muted, isFalse);

      // Drop again when all retries fail -> gracefully ends while keeping transcripts.
      await ws2.close(1006, 'offline');
      await Future<void>.delayed(const Duration(milliseconds: 160));
      expect(state.phase, VoiceCallPhase.error);
      expect(state.errorMessage, contains('重连超时'));
      expect(state.transcripts, hasLength(1));
      expect(state.transcripts.first.text, '已保存的一句话');
      expect(audio.stopped, isTrue);

      state.dispose();
      await audio.dispose();
    });
  });

  group('Voice entry visibility & VoiceCallPage UI', () {
    testWidgets('shows voice button for active thread, hides for archived, and refreshes after hangup',
        (tester) async {
      var voiceEnabled = true;
      var callCompleted = false;

      final adapter = _FakeAdapter((options) {
        if (options.method == 'GET' && options.path == '/api/client/v1/threads') {
          return _json([
            {'id': 'main', 'title': '主会话', 'state': 'active', 'updatedAt': 200},
            {'id': 't-arch', 'title': '归档旁聊', 'state': 'archived', 'updatedAt': 100},
          ]);
        }
        if (options.method == 'GET' && options.path == '/api/client/v1/models') {
          return _json({'defaultModelKey': null, 'models': []});
        }
        if (options.method == 'GET' && options.path == '/api/client/v1/notifications') {
          return _json({'unreadTotal': 0, 'byThread': {}});
        }
        if (options.method == 'GET' && options.path == '/api/client/v1/voice/status') {
          return _json({
            'enabled': voiceEnabled,
            'defaultVoice': 'zh_female_xiaohe_uranus_bigtts',
            'voices': [
              {'id': 'zh_female_xiaohe_uranus_bigtts', 'label': '小何 2.0'},
            ],
          });
        }
        if (options.method == 'GET' && options.path == '/api/client/v1/main') {
          return _json({
            'requests': callCompleted
                ? [
                    {
                      'seq': 1,
                      'requestId': 'voice-1',
                      'status': 'completed',
                      'receivedAt': 1764204000000,
                      'user': {'text': '帮我总结一下今天安排'},
                      'replies': [
                        {'id': 'r1', 'text': '今天下午三点有跑步计划。'},
                      ],
                    },
                  ]
                : [],
            'hasMore': false,
          });
        }
        return _json({'error': 'not found'}, status: 404);
      });

      final dio = Dio()..httpClientAdapter = adapter;
      final authState = await _createAuthenticatedState(dio: dio);
      final settingsState = SettingsState();
      await settingsState.restore();
      final cache = InMemoryCacheStore();
      final directoryState = DirectoryState(
        authState: authState,
        cache: cache,
        enableSse: false,
      );
      final chatState = ChatState(
        authState: authState,
        cache: cache,
        enableSse: false,
      );
      final audio = _FakeVoiceAudioBridge();
      final ws = _FakeVoiceWsConnection();
      final voiceCallState = VoiceCallState(
        authState: authState,
        audioBridge: audio,
        wsConnector: ({required uri, required headers}) async => ws,
      );

      await tester.pumpWidget(
        PersonalAssistantApp(
          authState: authState,
          settingsState: settingsState,
          directoryState: directoryState,
          chatState: chatState,
          voiceCallState: voiceCallState,
        ),
      );
      await tester.pumpAndSettle();

      // Voice button is visible on active main thread.
      expect(find.byKey(const Key('start_voice_call_button')), findsOneWidget);

      // Tap to enter VoiceCallPage.
      await tester.tap(find.byKey(const Key('start_voice_call_button')));
      await tester.pumpAndSettle();

      ws.emitServerJson({
        'type': 'ready',
        'threadId': 'main',
        'voice': 'zh_female_xiaohe_uranus_bigtts',
        'sampleRate': 16000,
        'threadBusy': false,
        'activeRequestId': null,
      });
      ws.emitServerJson({'type': 'asr_partial', 'text': '帮我总结一下'});
      ws.emitServerJson({
        'type': 'assistant_activity',
        'turnId': 't1',
        'requestId': 'voice-1',
        'label': '正在处理目标与记录',
      });
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));

      expect(find.byKey(const Key('voice_live_user_subtitle')), findsOneWidget);
      expect(find.byKey(const Key('voice_activity_badge')), findsOneWidget);
      expect(find.text('正在处理目标与记录'), findsOneWidget);

      // Mark server snapshot as having the voice turn, then hang up.
      callCompleted = true;
      await tester.tap(find.byKey(const Key('voice_hangup_button')));
      await tester.pumpAndSettle();

      // Back on ChatPage with refreshed voice transcript messages.
      expect(find.text('帮我总结一下今天安排'), findsOneWidget);
      expect(find.text('今天下午三点有跑步计划。'), findsOneWidget);

      // When voice becomes disabled on server, button hides.
      voiceEnabled = false;
      await tester.runAsync(() => directoryState.refreshVoiceStatus());
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('start_voice_call_button')), findsNothing);

      voiceCallState.dispose();
      await tester.runAsync(() => audio.dispose());
    });

    testWidgets('hides voice call button on archived thread even when enabled',
        (tester) async {
      final adapter = _FakeAdapter((options) {
        if (options.method == 'GET' && options.path == '/api/client/v1/threads') {
          return _json([
            {'id': 'main', 'title': '主会话', 'state': 'archived', 'updatedAt': 200},
          ]);
        }
        if (options.method == 'GET' && options.path == '/api/client/v1/models') {
          return _json({'defaultModelKey': null, 'models': []});
        }
        if (options.method == 'GET' && options.path == '/api/client/v1/notifications') {
          return _json({'unreadTotal': 0, 'byThread': {}});
        }
        if (options.method == 'GET' && options.path == '/api/client/v1/voice/status') {
          return _json({
            'enabled': true,
            'defaultVoice': 'zh_female_xiaohe_uranus_bigtts',
            'voices': [
              {'id': 'zh_female_xiaohe_uranus_bigtts', 'label': '小何 2.0'},
            ],
          });
        }
        if (options.method == 'GET' && options.path == '/api/client/v1/main') {
          return _json({'requests': [], 'hasMore': false});
        }
        return _json({'error': 'not found'}, status: 404);
      });

      final dio = Dio()..httpClientAdapter = adapter;
      final authState = await _createAuthenticatedState(dio: dio);
      final settingsState = SettingsState();
      await settingsState.restore();
      final cache = InMemoryCacheStore();
      final directoryState = DirectoryState(
        authState: authState,
        cache: cache,
        enableSse: false,
      );
      final chatState = ChatState(
        authState: authState,
        cache: cache,
        enableSse: false,
      );

      await tester.pumpWidget(
        PersonalAssistantApp(
          authState: authState,
          settingsState: settingsState,
          directoryState: directoryState,
          chatState: chatState,
        ),
      );
      await tester.pumpAndSettle();

      expect(directoryState.voiceStatus.enabled, isTrue);
      expect(find.byKey(const Key('start_voice_call_button')), findsNothing);
    });
  });
}
