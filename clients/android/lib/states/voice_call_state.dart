import 'dart:async';
import 'dart:convert';
import 'dart:ui' show AppLifecycleState;

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import '../common/voice_audio_channel.dart';
import '../common/voice_ws_client.dart';
import '../models/voice_models.dart';
import 'auth_state.dart';

class VoiceCallState extends ChangeNotifier {
  VoiceCallState({
    required this._authState,
    VoiceAudioBridge? audioBridge,
    VoiceWsConnector? wsConnector,
    this._idleTimeout = const Duration(minutes: 5),
    this._backgroundGracePeriod = const Duration(seconds: 15),
    this._reconnectWindow = const Duration(seconds: 8),
    this._maxReconnectAttempts = 2,
    this._reconnectBaseDelay = const Duration(milliseconds: 800),
    this._busyPollInterval = const Duration(milliseconds: 1500),
    this._checkThreadBusy,
    void Function(VoiceHapticType type)? onHaptic,
  }) : _audioBridge = audioBridge ?? const PlatformVoiceAudioBridge(),
       _wsConnector = wsConnector ?? IoVoiceWsConnection.connect,
       _onHaptic = onHaptic ?? _defaultHaptic {
    _authState.addListener(_onAuthChanged);
  }

  final AuthState _authState;
  final VoiceAudioBridge _audioBridge;
  final VoiceWsConnector _wsConnector;
  final Duration _idleTimeout;
  final Duration _backgroundGracePeriod;
  final Duration _reconnectWindow;
  final int _maxReconnectAttempts;
  final Duration _reconnectBaseDelay;
  final Duration _busyPollInterval;
  final Future<bool> Function(String threadId)? _checkThreadBusy;
  final void Function(VoiceHapticType type) _onHaptic;

  VoiceWsConnection? _ws;
  StreamSubscription<VoiceWsFrame>? _wsSub;
  StreamSubscription<VoiceAudioEvent>? _audioSub;
  Timer? _elapsedTimer;
  Timer? _idleTimer;
  Timer? _backgroundTimer;
  Timer? _busyPollTimer;
  int _sessionGeneration = 0;

  String? _threadId;
  String _threadTitle = '主会话';
  String? _requestedVoice;
  VoiceCallPhase _phase = VoiceCallPhase.idle;
  bool _muted = false;
  bool _speakerphone = true;
  String _audioRoute = 'speaker';
  double _audioLevel = 0.0;
  String? _liveUserText;
  String? _liveAssistantText;
  String? _activityLabel;
  String? _errorMessage;
  bool _waitingForExistingRequest = false;
  int _reconnectAttempt = 0;
  bool _audioStarted = false;
  bool _dropIncomingAudio = false;
  bool _keepScreenOn = false;
  bool _reconnecting = false;
  Duration _elapsed = Duration.zero;
  final List<VoiceTranscriptEntry> _transcripts = <VoiceTranscriptEntry>[];

  String? get threadId => _threadId;
  String get threadTitle => _threadTitle;
  VoiceCallPhase get phase => _phase;
  bool get muted => _muted;
  bool get speakerphone => _speakerphone;
  String get audioRoute => _audioRoute;
  double get audioLevel => _audioLevel;
  String? get liveUserText => _liveUserText;
  String? get liveAssistantText => _liveAssistantText;
  String? get activityLabel => _activityLabel;
  String? get errorMessage => _errorMessage;
  bool get waitingForExistingRequest => _waitingForExistingRequest;
  int get reconnectAttempt => _reconnectAttempt;
  int get maxReconnectAttempts => _maxReconnectAttempts;
  Duration get elapsed => _elapsed;
  List<VoiceTranscriptEntry> get transcripts =>
      List<VoiceTranscriptEntry>.unmodifiable(_transcripts);

  bool get isActive =>
      _phase == VoiceCallPhase.connecting ||
      _phase == VoiceCallPhase.reconnecting ||
      _phase == VoiceCallPhase.listening ||
      _phase == VoiceCallPhase.thinking ||
      _phase == VoiceCallPhase.speaking;

  bool get canInterrupt =>
      _phase == VoiceCallPhase.thinking ||
      _phase == VoiceCallPhase.speaking ||
      _waitingForExistingRequest;

  static void _defaultHaptic(VoiceHapticType type) {
    switch (type) {
      case VoiceHapticType.listening:
        unawaited(HapticFeedback.lightImpact());
      case VoiceHapticType.interrupt:
        unawaited(HapticFeedback.mediumImpact());
      case VoiceHapticType.hangup:
        unawaited(HapticFeedback.lightImpact());
    }
  }

  void _onAuthChanged() {
    if (!_authState.isAuthenticated && isActive) {
      unawaited(endCall(errorMessage: '设备登录已失效，通话已断开。'));
    }
  }

  void onAppLifecycleChanged(AppLifecycleState state) {
    if (!isActive) return;
    if (state == AppLifecycleState.paused ||
        state == AppLifecycleState.hidden ||
        state == AppLifecycleState.detached) {
      if (_backgroundTimer != null) return;
      final gen = _sessionGeneration;
      _backgroundTimer = Timer(_backgroundGracePeriod, () {
        _backgroundTimer = null;
        if (gen != _sessionGeneration || !isActive) return;
        unawaited(endCall(errorMessage: '应用退至后台超过 15 秒，通话已自动结束。'));
      });
    } else if (state == AppLifecycleState.resumed) {
      _backgroundTimer?.cancel();
      _backgroundTimer = null;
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
    _requestedVoice = voice;
    _phase = VoiceCallPhase.connecting;
    _muted = false;
    _speakerphone = true;
    _audioRoute = 'speaker';
    _audioLevel = 0.0;
    _liveUserText = null;
    _liveAssistantText = null;
    _activityLabel = null;
    _errorMessage = null;
    _waitingForExistingRequest = false;
    _reconnectAttempt = 0;
    _audioStarted = false;
    _dropIncomingAudio = false;
    _reconnecting = false;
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

    _keepScreenOn = true;
    unawaited(_audioBridge.setKeepScreenOn(true));

    await _connectSocket(gen);
  }

  Future<void> _connectSocket(int gen) async {
    final threadId = _threadId;
    if (threadId == null || gen != _sessionGeneration) return;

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
      await endCall(errorMessage: e.message);
      return;
    } catch (e) {
      if (gen != _sessionGeneration) return;
      await endCall(errorMessage: '无法建立语音连接：$e');
      return;
    }

    if (gen != _sessionGeneration) {
      unawaited(conn.close());
      return;
    }

    _attachSocket(gen, conn);
  }

  void _attachSocket(int gen, VoiceWsConnection conn) {
    _ws = conn;
    _wsSub = conn.frames.listen(
      (frame) => _handleWsFrame(gen, frame),
      onError: (Object error) {
        if (gen != _sessionGeneration || !isActive || _reconnecting) return;
        unawaited(_attemptReconnect(gen));
      },
      onDone: () {
        if (gen != _sessionGeneration || !isActive || _reconnecting) return;
        unawaited(_attemptReconnect(gen));
      },
    );

    final voice = _requestedVoice;
    if (voice != null && voice.isNotEmpty) {
      conn.sendJson({'type': 'start', 'voice': voice});
    }
  }

  Future<void> _attemptReconnect(int gen) async {
    if (_reconnecting || gen != _sessionGeneration || !isActive) return;
    _reconnecting = true;
    _cancelIdleTimer();
    _stopBusyPoll();
    _activityLabel = null;
    _dropIncomingAudio = true;
    _phase = VoiceCallPhase.reconnecting;
    _reconnectAttempt = 0;

    final oldSub = _wsSub;
    _wsSub = null;
    if (oldSub != null) {
      unawaited(oldSub.cancel());
    }
    final oldWs = _ws;
    _ws = null;
    if (oldWs != null) {
      unawaited(oldWs.close());
    }

    if (_audioStarted) {
      unawaited(_audioBridge.setMuted(true));
      unawaited(_audioBridge.flushPlayback());
      unawaited(_audioBridge.setAssistantSpeaking(false));
    }
    notifyListeners();

    final deadline = DateTime.now().add(_reconnectWindow);
    final threadId = _threadId;
    if (threadId == null) {
      _reconnecting = false;
      await endCall(errorMessage: '语音连接已断开。');
      return;
    }

    for (var attempt = 1; attempt <= _maxReconnectAttempts; attempt++) {
      if (gen != _sessionGeneration || !isActive) {
        _reconnecting = false;
        return;
      }
      final remaining = deadline.difference(DateTime.now());
      if (remaining <= Duration.zero) break;

      _reconnectAttempt = attempt;
      notifyListeners();

      final delay = _reconnectBaseDelay * attempt;
      final wait = delay < remaining ? delay : remaining;
      await Future<void>.delayed(wait);
      if (gen != _sessionGeneration || !isActive) {
        _reconnecting = false;
        return;
      }

      final connectRemaining = deadline.difference(DateTime.now());
      if (connectRemaining <= Duration.zero) break;

      try {
        final uri = _authState.api.buildVoiceWsUri(threadId);
        final headers = _authState.api.authHeaders();
        final conn = await _wsConnector(uri: uri, headers: headers)
            .timeout(connectRemaining);
        if (gen != _sessionGeneration || !isActive) {
          unawaited(conn.close());
          _reconnecting = false;
          return;
        }
        _reconnecting = false;
        _attachSocket(gen, conn);
        return;
      } on VoiceWsConnectException catch (e) {
        if (gen != _sessionGeneration) {
          _reconnecting = false;
          return;
        }
        if (e.statusCode == 401) {
          _reconnecting = false;
          unawaited(_authState.handleUnauthorized());
          await endCall(errorMessage: '设备登录已失效，通话已断开。');
          return;
        }
        if (e.statusCode == 409 || e.statusCode == 503) {
          _reconnecting = false;
          await endCall(errorMessage: e.message);
          return;
        }
      } catch (_) {
        // Retry next attempt if budget remains.
      }
    }

    _reconnecting = false;
    if (gen == _sessionGeneration && isActive) {
      await endCall(errorMessage: '网络重连超时，通话已结束，已完成的对话记录已保留。');
    }
  }

  Future<void> takeOverBusyThread() async {
    if (!isActive || !_waitingForExistingRequest) return;
    final gen = _sessionGeneration;
    _waitingForExistingRequest = false;
    _stopBusyPoll();
    _onHaptic(VoiceHapticType.interrupt);
    _ws?.sendJson({'type': 'interrupt', 'reason': 'manual'});
    _phase = VoiceCallPhase.listening;
    notifyListeners();
    await _ensureAudioReadyAndListening(gen);
  }

  Future<void> toggleMute() async {
    if (!isActive) return;
    _muted = !_muted;
    if (_muted) {
      _audioLevel = 0.0;
    }
    notifyListeners();
    if (_audioStarted && !_reconnecting && !_waitingForExistingRequest) {
      await _audioBridge.setMuted(_muted);
    }
  }

  Future<void> toggleSpeakerphone() async {
    if (!isActive) return;
    _speakerphone = !_speakerphone;
    _audioRoute = _speakerphone ? 'speaker' : 'earpiece';
    notifyListeners();
    if (_audioStarted) {
      await _audioBridge.setSpeakerphone(_speakerphone);
    }
  }

  Future<void> manualInterrupt() async {
    if (!isActive) return;
    if (_waitingForExistingRequest) {
      await takeOverBusyThread();
      return;
    }
    _dropIncomingAudio = true;
    _activityLabel = null;
    if (_phase == VoiceCallPhase.speaking || _phase == VoiceCallPhase.thinking) {
      _phase = VoiceCallPhase.listening;
    }
    _onHaptic(VoiceHapticType.interrupt);
    _resetIdleTimer();
    notifyListeners();
    await _audioBridge.flushPlayback();
    await _audioBridge.setAssistantSpeaking(false);
    _ws?.sendJson({'type': 'interrupt', 'reason': 'manual'});
  }

  Future<void> endCall({String? errorMessage}) async {
    final wasActive = isActive;
    final sendStop = errorMessage == null;
    _audioLevel = 0.0;
    _activityLabel = null;
    _waitingForExistingRequest = false;
    _reconnectAttempt = 0;
    _reconnecting = false;
    if (errorMessage != null) {
      _phase = VoiceCallPhase.error;
      _errorMessage = errorMessage;
    } else {
      _phase = VoiceCallPhase.ended;
    }
    if (wasActive) {
      _onHaptic(VoiceHapticType.hangup);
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
        final threadBusy = msg['threadBusy'] == true;
        _reconnectAttempt = 0;
        _dropIncomingAudio = false;
        _startElapsedTimer(gen);
        if (threadBusy) {
          _waitingForExistingRequest = true;
          _phase = VoiceCallPhase.listening;
          _cancelIdleTimer();
          if (_audioStarted) {
            unawaited(_audioBridge.setMuted(true));
          }
          _startBusyPoll(gen);
          notifyListeners();
        } else {
          _waitingForExistingRequest = false;
          _stopBusyPoll();
          _phase = VoiceCallPhase.listening;
          notifyListeners();
          unawaited(_ensureAudioReadyAndListening(gen));
        }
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
          if (nextPhase == VoiceCallPhase.listening) {
            if (!_waitingForExistingRequest) {
              _resetIdleTimer();
            }
          } else {
            _cancelIdleTimer();
          }
          notifyListeners();
        }
      case 'asr_partial':
        final text = msg['text'] as String? ?? '';
        _liveUserText = text;
        if (text.trim().isNotEmpty) {
          _resetIdleTimer();
        }
        notifyListeners();
      case 'asr_final':
        final text = (msg['text'] as String? ?? '').trim();
        final turnId = msg['turnId'] as String?;
        _liveUserText = null;
        _liveAssistantText = null;
        _activityLabel = null;
        _dropIncomingAudio = false;
        _cancelIdleTimer();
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
        _cancelIdleTimer();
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

  Future<void> _ensureAudioReadyAndListening(int gen) async {
    if (gen != _sessionGeneration || !isActive) return;
    if (!_audioStarted) {
      _audioStarted = true;
      _audioSub = _audioBridge.events().listen(
        (event) => _handleAudioEvent(gen, event),
      );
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
    }
    await _audioBridge.setMuted(_muted);
    if (gen != _sessionGeneration || !isActive) return;
    _onHaptic(VoiceHapticType.listening);
    _resetIdleTimer();
  }

  void _startElapsedTimer(int gen) {
    if (_elapsedTimer != null) return;
    _elapsedTimer = Timer.periodic(const Duration(seconds: 1), (_) {
      if (gen != _sessionGeneration || !isActive) return;
      _elapsed += const Duration(seconds: 1);
      notifyListeners();
    });
  }

  void _startBusyPoll(int gen) {
    _stopBusyPoll();
    _busyPollTimer = Timer.periodic(_busyPollInterval, (_) {
      if (gen != _sessionGeneration || !_waitingForExistingRequest || !isActive) {
        _stopBusyPoll();
        return;
      }
      unawaited(_pollBusyThread(gen));
    });
  }

  Future<void> _pollBusyThread(int gen) async {
    final threadId = _threadId;
    if (threadId == null || gen != _sessionGeneration || !_waitingForExistingRequest) {
      return;
    }
    try {
      final stillBusy = _checkThreadBusy != null
          ? await _checkThreadBusy(threadId)
          : await _defaultCheckThreadBusy(threadId);
      if (gen != _sessionGeneration || !_waitingForExistingRequest || !isActive) {
        return;
      }
      if (!stillBusy) {
        _waitingForExistingRequest = false;
        _stopBusyPoll();
        _phase = VoiceCallPhase.listening;
        notifyListeners();
        await _ensureAudioReadyAndListening(gen);
      }
    } catch (_) {
      // Keep waiting on transient poll failure.
    }
  }

  Future<bool> _defaultCheckThreadBusy(String threadId) async {
    final snapshot = await _authState.api.getThreadSnapshot(threadId, limit: 5);
    return snapshot.requests.any(
      (r) => r.status == 'running' || r.status == 'queued',
    );
  }

  void _stopBusyPoll() {
    _busyPollTimer?.cancel();
    _busyPollTimer = null;
  }

  void _resetIdleTimer() {
    _cancelIdleTimer();
    if (!isActive ||
        _waitingForExistingRequest ||
        _reconnecting ||
        _phase != VoiceCallPhase.listening) {
      return;
    }
    final gen = _sessionGeneration;
    _idleTimer = Timer(_idleTimeout, () {
      _idleTimer = null;
      if (gen != _sessionGeneration || !isActive) return;
      unawaited(endCall(errorMessage: '已连续 5 分钟无有效语音输入，通话已自动挂断。'));
    });
  }

  void _cancelIdleTimer() {
    _idleTimer?.cancel();
    _idleTimer = null;
  }

  void _handleAudioEvent(int gen, VoiceAudioEvent event) {
    if (gen != _sessionGeneration || !isActive) return;
    if (_reconnecting || _waitingForExistingRequest) return;
    switch (event.type) {
      case VoiceAudioEventType.audioFrame:
        final pcm = event.pcm;
        if (!_muted && pcm != null && pcm.isNotEmpty) {
          _ws?.sendBinary(pcm);
        }
      case VoiceAudioEventType.speechStart:
        _resetIdleTimer();
        if (event.bargeIn ||
            _phase == VoiceCallPhase.speaking ||
            _phase == VoiceCallPhase.thinking) {
          _dropIncomingAudio = true;
          _activityLabel = null;
          _phase = VoiceCallPhase.listening;
          _onHaptic(VoiceHapticType.interrupt);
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
      case VoiceAudioEventType.routeChanged:
        final route = event.route;
        if (route != null && route.isNotEmpty) {
          _audioRoute = route;
          _speakerphone = route == 'speaker';
          notifyListeners();
        }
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
    _cancelIdleTimer();
    _backgroundTimer?.cancel();
    _backgroundTimer = null;
    _stopBusyPoll();

    if (_keepScreenOn) {
      _keepScreenOn = false;
      unawaited(_audioBridge.setKeepScreenOn(false));
    }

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
