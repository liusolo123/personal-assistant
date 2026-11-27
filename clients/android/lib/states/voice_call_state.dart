import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';

import '../common/voice_audio_channel.dart';
import '../common/voice_ws_client.dart';
import '../models/voice_models.dart';
import 'auth_state.dart';

class VoiceCallState extends ChangeNotifier {
  VoiceCallState({
    required this._authState,
    VoiceAudioBridge? audioBridge,
    VoiceWsConnector? wsConnector,
  }) : _audioBridge = audioBridge ?? const PlatformVoiceAudioBridge(),
       _wsConnector = wsConnector ?? IoVoiceWsConnection.connect {
    _authState.addListener(_onAuthChanged);
  }

  final AuthState _authState;
  final VoiceAudioBridge _audioBridge;
  final VoiceWsConnector _wsConnector;

  VoiceWsConnection? _ws;
  StreamSubscription<VoiceWsFrame>? _wsSub;
  StreamSubscription<VoiceAudioEvent>? _audioSub;
  Timer? _elapsedTimer;
  int _sessionGeneration = 0;

  String? _threadId;
  String _threadTitle = '主会话';
  VoiceCallPhase _phase = VoiceCallPhase.idle;
  bool _muted = false;
  bool _speakerphone = true;
  double _audioLevel = 0.0;
  String? _liveUserText;
  String? _liveAssistantText;
  String? _activityLabel;
  String? _errorMessage;
  bool _threadBusyOnJoin = false;
  bool _audioStarted = false;
  bool _dropIncomingAudio = false;
  Duration _elapsed = Duration.zero;
  final List<VoiceTranscriptEntry> _transcripts = <VoiceTranscriptEntry>[];

  String? get threadId => _threadId;
  String get threadTitle => _threadTitle;
  VoiceCallPhase get phase => _phase;
  bool get muted => _muted;
  bool get speakerphone => _speakerphone;
  double get audioLevel => _audioLevel;
  String? get liveUserText => _liveUserText;
  String? get liveAssistantText => _liveAssistantText;
  String? get activityLabel => _activityLabel;
  String? get errorMessage => _errorMessage;
  bool get threadBusyOnJoin => _threadBusyOnJoin;
  Duration get elapsed => _elapsed;
  List<VoiceTranscriptEntry> get transcripts =>
      List<VoiceTranscriptEntry>.unmodifiable(_transcripts);

  bool get isActive =>
      _phase == VoiceCallPhase.connecting ||
      _phase == VoiceCallPhase.listening ||
      _phase == VoiceCallPhase.thinking ||
      _phase == VoiceCallPhase.speaking;

  bool get canInterrupt =>
      _phase == VoiceCallPhase.thinking || _phase == VoiceCallPhase.speaking;

  void _onAuthChanged() {
    if (!_authState.isAuthenticated && isActive) {
      unawaited(endCall(errorMessage: '设备登录已失效，通话已断开。'));
    }
  }

  Future<void> startCall({
    required String threadId,
    required String threadTitle,
    String? voice,
  }) async {
    await _teardown(sendStop: false);
    final gen = ++_sessionGeneration;

    _threadId = threadId;
    _threadTitle = threadTitle;
    _phase = VoiceCallPhase.connecting;
    _muted = false;
    _speakerphone = true;
    _audioLevel = 0.0;
    _liveUserText = null;
    _liveAssistantText = null;
    _activityLabel = null;
    _errorMessage = null;
    _threadBusyOnJoin = false;
    _audioStarted = false;
    _dropIncomingAudio = false;
    _elapsed = Duration.zero;
    _transcripts.clear();
    notifyListeners();

    final granted = await _audioBridge.requestRecordPermission();
    if (gen != _sessionGeneration) return;
    if (!granted) {
      _phase = VoiceCallPhase.error;
      _errorMessage = '需要麦克风权限才能进行语音通话。';
      notifyListeners();
      return;
    }

    final uri = _authState.api.buildVoiceWsUri(threadId);
    final headers = _authState.api.authHeaders();
    VoiceWsConnection conn;
    try {
      conn = await _wsConnector(uri: uri, headers: headers);
    } on VoiceWsConnectException catch (e) {
      if (gen != _sessionGeneration) return;
      if (e.statusCode == 401) {
        unawaited(_authState.handleUnauthorized());
      }
      _phase = VoiceCallPhase.error;
      _errorMessage = e.message;
      notifyListeners();
      return;
    } catch (e) {
      if (gen != _sessionGeneration) return;
      _phase = VoiceCallPhase.error;
      _errorMessage = '无法建立语音连接：$e';
      notifyListeners();
      return;
    }

    if (gen != _sessionGeneration) {
      unawaited(conn.close());
      return;
    }

    _ws = conn;
    _wsSub = conn.frames.listen(
      (frame) => _handleWsFrame(gen, frame),
      onError: (Object error) {
        if (gen != _sessionGeneration || !isActive) return;
        unawaited(endCall(errorMessage: '语音连接异常中断。'));
      },
      onDone: () {
        if (gen != _sessionGeneration || !isActive) return;
        unawaited(endCall(errorMessage: '语音连接已断开。'));
      },
    );

    if (voice != null && voice.isNotEmpty) {
      conn.sendJson({'type': 'start', 'voice': voice});
    }
  }

  Future<void> toggleMute() async {
    if (!isActive) return;
    _muted = !_muted;
    if (_muted) {
      _audioLevel = 0.0;
    }
    notifyListeners();
    await _audioBridge.setMuted(_muted);
  }

  Future<void> toggleSpeakerphone() async {
    if (!isActive) return;
    _speakerphone = !_speakerphone;
    notifyListeners();
    await _audioBridge.setSpeakerphone(_speakerphone);
  }

  Future<void> manualInterrupt() async {
    if (!isActive) return;
    _dropIncomingAudio = true;
    _activityLabel = null;
    if (_phase == VoiceCallPhase.speaking || _phase == VoiceCallPhase.thinking) {
      _phase = VoiceCallPhase.listening;
    }
    notifyListeners();
    await _audioBridge.flushPlayback();
    await _audioBridge.setAssistantSpeaking(false);
    _ws?.sendJson({'type': 'interrupt', 'reason': 'manual'});
  }

  Future<void> endCall({String? errorMessage}) async {
    final sendStop = errorMessage == null;
    _audioLevel = 0.0;
    _activityLabel = null;
    if (errorMessage != null) {
      _phase = VoiceCallPhase.error;
      _errorMessage = errorMessage;
    } else {
      _phase = VoiceCallPhase.ended;
    }
    notifyListeners();
    await _teardown(sendStop: sendStop);
  }

  void clearError() {
    if (_errorMessage == null) return;
    _errorMessage = null;
    notifyListeners();
  }

  void _handleWsFrame(int gen, VoiceWsFrame frame) {
    if (gen != _sessionGeneration) return;
    if (frame.isBinary) {
      final pcm = frame.binary;
      if (pcm != null && pcm.isNotEmpty && !_dropIncomingAudio && isActive) {
        unawaited(_audioBridge.feedPlaybackAudio(pcm));
      }
      return;
    }
    final rawText = frame.text;
    if (rawText == null || rawText.isEmpty) return;

    Map<String, dynamic> msg;
    try {
      final decoded = jsonDecode(rawText);
      if (decoded is! Map<String, dynamic>) return;
      msg = decoded;
    } catch (_) {
      return;
    }

    switch (msg['type']) {
      case 'ready':
        _threadBusyOnJoin = msg['threadBusy'] == true;
        if (_phase == VoiceCallPhase.connecting) {
          _phase = VoiceCallPhase.listening;
        }
        notifyListeners();
        unawaited(_startAudioEngine(gen));
      case 'state':
        final rawState = msg['state'] as String?;
        final nextPhase = _parseVoiceState(rawState);
        if (nextPhase != null) {
          _phase = nextPhase;
          unawaited(
            _audioBridge.setAssistantSpeaking(
              nextPhase == VoiceCallPhase.speaking,
            ),
          );
          notifyListeners();
        }
      case 'asr_partial':
        final text = msg['text'] as String? ?? '';
        _liveUserText = text;
        notifyListeners();
      case 'asr_final':
        final text = (msg['text'] as String? ?? '').trim();
        final turnId = msg['turnId'] as String?;
        _liveUserText = null;
        _liveAssistantText = null;
        _activityLabel = null;
        _dropIncomingAudio = false;
        if (text.isNotEmpty) {
          _transcripts.add(
            VoiceTranscriptEntry(
              role: VoiceSpeakerRole.user,
              text: text,
              turnId: turnId,
            ),
          );
        }
        notifyListeners();
      case 'assistant_activity':
        final label = msg['label'] as String?;
        _activityLabel =
            label != null && label.trim().isNotEmpty ? label.trim() : null;
        notifyListeners();
      case 'assistant_delta':
        final delta = msg['text'] as String? ?? '';
        if (delta.isNotEmpty) {
          _liveAssistantText = '${_liveAssistantText ?? ''}$delta';
          _activityLabel = null;
          notifyListeners();
        }
      case 'tts_start':
        _dropIncomingAudio = false;
        _phase = VoiceCallPhase.speaking;
        unawaited(_audioBridge.setAssistantSpeaking(true));
        notifyListeners();
      case 'tts_end':
        unawaited(_audioBridge.setAssistantSpeaking(false));
      case 'turn_done':
        final status = msg['status'] as String? ?? 'completed';
        final turnId = msg['turnId'] as String?;
        final pendingText = _liveAssistantText?.trim() ?? '';
        if (pendingText.isNotEmpty) {
          _transcripts.add(
            VoiceTranscriptEntry(
              role: VoiceSpeakerRole.assistant,
              text: pendingText,
              turnId: turnId,
              interrupted: status == 'interrupted',
            ),
          );
        }
        _liveAssistantText = null;
        _activityLabel = null;
        if (status == 'failed') {
          final err = msg['error'] as String?;
          if (err != null && err.isNotEmpty) {
            _errorMessage = err;
          }
        }
        notifyListeners();
      case 'error':
        final message = msg['message'] as String? ?? '语音服务发生异常。';
        final recoverable = msg['recoverable'] as bool? ?? true;
        if (recoverable) {
          _errorMessage = message;
          notifyListeners();
        } else {
          unawaited(endCall(errorMessage: message));
        }
      default:
        break;
    }
  }

  Future<void> _startAudioEngine(int gen) async {
    if (_audioStarted || gen != _sessionGeneration) return;
    _audioStarted = true;
    try {
      await _audioBridge.start(speakerphone: _speakerphone);
    } catch (e) {
      if (gen != _sessionGeneration) return;
      await endCall(errorMessage: '音频引擎启动失败：$e');
      return;
    }
    if (gen != _sessionGeneration) {
      await _audioBridge.stop();
      return;
    }
    _audioSub = _audioBridge.events().listen(
      (event) => _handleAudioEvent(gen, event),
    );
    _elapsedTimer?.cancel();
    _elapsedTimer = Timer.periodic(const Duration(seconds: 1), (_) {
      if (gen != _sessionGeneration || !isActive) return;
      _elapsed += const Duration(seconds: 1);
      notifyListeners();
    });
  }

  void _handleAudioEvent(int gen, VoiceAudioEvent event) {
    if (gen != _sessionGeneration || !isActive) return;
    switch (event.type) {
      case VoiceAudioEventType.audioFrame:
        final pcm = event.pcm;
        if (!_muted && pcm != null && pcm.isNotEmpty) {
          _ws?.sendBinary(pcm);
        }
      case VoiceAudioEventType.speechStart:
        if (event.bargeIn ||
            _phase == VoiceCallPhase.speaking ||
            _phase == VoiceCallPhase.thinking) {
          _dropIncomingAudio = true;
          _activityLabel = null;
          _phase = VoiceCallPhase.listening;
          unawaited(_audioBridge.flushPlayback());
          unawaited(_audioBridge.setAssistantSpeaking(false));
          notifyListeners();
        }
        _ws?.sendJson({'type': 'speech_start'});
      case VoiceAudioEventType.speechEnd:
        _ws?.sendJson({'type': 'speech_end'});
      case VoiceAudioEventType.level:
        _audioLevel = _muted ? 0.0 : event.level;
        notifyListeners();
      case VoiceAudioEventType.audioFocusLost:
        unawaited(endCall(errorMessage: '音频焦点被其他应用占用，通话已结束。'));
      case VoiceAudioEventType.error:
        unawaited(endCall(errorMessage: event.message ?? '音频设备异常，通话已结束。'));
    }
  }

  VoiceCallPhase? _parseVoiceState(String? state) {
    switch (state) {
      case 'listening':
        return VoiceCallPhase.listening;
      case 'thinking':
        return VoiceCallPhase.thinking;
      case 'speaking':
        return VoiceCallPhase.speaking;
      default:
        return null;
    }
  }

  Future<void> _teardown({required bool sendStop}) async {
    _sessionGeneration++;
    _elapsedTimer?.cancel();
    _elapsedTimer = null;

    final audioSub = _audioSub;
    _audioSub = null;
    if (audioSub != null) {
      unawaited(audioSub.cancel());
    }

    if (_audioStarted) {
      _audioStarted = false;
      await _audioBridge.stop();
    }

    final wsSub = _wsSub;
    _wsSub = null;
    if (wsSub != null) {
      unawaited(wsSub.cancel());
    }

    final ws = _ws;
    _ws = null;
    if (ws != null) {
      if (sendStop) {
        ws.sendJson({'type': 'stop'});
      }
      await ws.close();
    }
  }

  @override
  void dispose() {
    _authState.removeListener(_onAuthChanged);
    unawaited(_teardown(sendStop: false));
    super.dispose();
  }
}
