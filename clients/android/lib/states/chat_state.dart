import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';

import '../common/api_client.dart';
import '../common/app_config.dart';
import '../common/cache_db.dart';
import '../common/formatters.dart';
import '../common/sse_client.dart';
import '../models/chat_models.dart';
import '../models/thread_models.dart';
import 'auth_state.dart';

class ChatState extends ChangeNotifier {
  ChatState({
    required this._authState,
    required this._cache,
    this.enableSse = true,
  }) {
    _authState.addListener(_onAuthChanged);
  }

  final AuthState _authState;
  final CacheStore _cache;
  final bool enableSse;

  String _threadId = AppConfig.mainThreadId;
  String? _activeAccountKey;
  SseClient? _sse;
  SseConnectionState _connectionState = SseConnectionState.disconnected;

  List<ChatRequest> _requests = const [];
  bool _hasMore = false;
  int? _oldestSeq;
  bool _loadingMore = false;
  bool _initialLoaded = false;

  LiveDraft? _liveDraft;
  LiveActivity? _liveActivity;
  String? _stoppingId;
  String? _insertionTarget;
  ThreadModelSelection? _modelSelection;

  bool _sending = false;
  String? _errorBanner;

  String? _pendingDeltaRequestId;
  final StringBuffer _pendingDeltaText = StringBuffer();
  Timer? _deltaFlushTimer;
  Timer? _draftSaveTimer;

  String get threadId => _threadId;
  SseConnectionState get connectionState => _connectionState;
  List<ChatRequest> get requests => _requests;
  bool get hasMore => _hasMore;
  int? get oldestSeq => _oldestSeq;
  bool get loadingMore => _loadingMore;
  bool get initialLoaded => _initialLoaded;
  LiveDraft? get liveDraft => _liveDraft;
  LiveActivity? get liveActivity => _liveActivity;
  String? get stoppingId => _stoppingId;
  String? get insertionTarget => _insertionTarget;
  ThreadModelSelection? get modelSelection => _modelSelection;
  bool get sending => _sending;
  String? get errorBanner => _errorBanner;

  String? get activeRunningRequestId {
    for (var i = _requests.length - 1; i >= 0; i--) {
      if (_requests[i].status == 'running') return _requests[i].requestId;
    }
    return null;
  }

  String? get _currentAccountKey {
    final session = _authState.session;
    if (session == null) return null;
    return '${session.serverUrl}|${session.username}';
  }

  void _onAuthChanged() {
    final nextKey = _currentAccountKey;
    if (nextKey == null && _activeAccountKey != null) {
      _activeAccountKey = null;
      unawaited(_closeSse());
      _clearDeltaBuffer();
      _requests = const [];
      _hasMore = false;
      _oldestSeq = null;
      _liveDraft = null;
      _liveActivity = null;
      _stoppingId = null;
      _insertionTarget = null;
      _modelSelection = null;
      _errorBanner = null;
      _initialLoaded = false;
      notifyListeners();
    }
  }

  Future<String> openThread(String nextThreadId) async {
    final accountKey = _currentAccountKey;
    if (accountKey == null) return '';

    final switching =
        _threadId != nextThreadId || _activeAccountKey != accountKey;
    _threadId = nextThreadId;
    _activeAccountKey = accountKey;

    if (switching) {
      unawaited(_closeSse());
      _clearDeltaBuffer();
      _requests = const [];
      _hasMore = false;
      _oldestSeq = null;
      _loadingMore = false;
      _initialLoaded = false;
      _liveDraft = null;
      _liveActivity = null;
      _stoppingId = null;
      _insertionTarget = null;
      _modelSelection = null;
      _errorBanner = null;
      notifyListeners();
    }

    final cachedMessages = await _cache.readMessages(accountKey, nextThreadId);
    final cachedDraft = await _cache.readDraft(accountKey, nextThreadId);
    if (_threadId != nextThreadId || _activeAccountKey != accountKey) {
      return '';
    }

    if (cachedMessages.isNotEmpty && _requests.isEmpty) {
      _requests = cachedMessages;
      _initialLoaded = true;
      notifyListeners();
    }

    if (enableSse) {
      _startSse(accountKey, nextThreadId);
    } else {
      await refreshSnapshot();
    }
    return cachedDraft;
  }

  void _startSse(String accountKey, String targetThreadId) {
    unawaited(_closeSse());
    final client = SseClient(
      uriProvider: () => _authState.api.buildThreadEventsUri(targetThreadId),
      headersProvider: () => _authState.api.authHeaders(),
      onStateChange: (state) {
        if (_threadId != targetThreadId || _activeAccountKey != accountKey) {
          return;
        }
        _connectionState = state;
        notifyListeners();
      },
      onUnauthorized: _authState.handleUnauthorized,
      onEvent: (event) {
        if (_threadId != targetThreadId || _activeAccountKey != accountKey) {
          return;
        }
        _handleSseEvent(accountKey, targetThreadId, event);
      },
    );
    _sse = client;
    client.start();
  }

  void _handleSseEvent(
    String accountKey,
    String targetThreadId,
    SseEvent event,
  ) {
    try {
      final decoded = jsonDecode(event.data);
      if (decoded is! Map<String, dynamic>) return;

      switch (event.event) {
        case 'snapshot':
          final snapshot = ThreadSnapshot.fromJson(decoded);
          _applySnapshot(accountKey, targetThreadId, snapshot);
        case 'request':
          final req = ChatRequest.fromJson(decoded);
          _upsertRequest(accountKey, targetThreadId, req);
        case 'request-removed':
          final requestId = decoded['requestId'] as String?;
          if (requestId != null) {
            _requests = _requests
                .where((r) => r.requestId != requestId)
                .toList(growable: false);
            unawaited(_cache.saveMessages(accountKey, targetThreadId, _requests));
            notifyListeners();
          }
        case 'delta':
          final requestId = decoded['requestId'] as String?;
          final text = decoded['text'] as String?;
          if (requestId != null && text != null && text.isNotEmpty) {
            _appendDelta(requestId, text);
          }
        case 'activity':
          final requestId = decoded['requestId'] as String?;
          final label = decoded['label'] as String?;
          if (requestId != null && label != null && label.isNotEmpty) {
            _liveActivity = LiveActivity(requestId: requestId, label: label);
          } else {
            _liveActivity = null;
          }
          notifyListeners();
        case 'attachment-deleted':
          final id = decoded['id'] as String?;
          if (id != null) {
            _markAttachmentDeleted(accountKey, targetThreadId, id);
          }
        case 'output-deleted':
          final id = decoded['id'] as String?;
          if (id != null) {
            _markOutputDeleted(accountKey, targetThreadId, id);
          }
        case 'stopping':
          _stoppingId = decoded['requestId'] as String?;
          notifyListeners();
        case 'steering':
          _insertionTarget = decoded['requestId'] as String?;
          notifyListeners();
        case 'model':
          _modelSelection = ThreadModelSelection.fromJson(decoded);
          notifyListeners();
        default:
          break;
      }
    } catch (_) {
      // Ignore malformed SSE payload.
    }
  }

  void _applySnapshot(
    String accountKey,
    String targetThreadId,
    ThreadSnapshot snapshot,
  ) {
    _clearDeltaBuffer();
    final incoming = snapshot.requests;
    final incomingIds = incoming.map((r) => r.requestId).toSet();
    final incomingMinSeq = incoming
        .map((r) => r.seq)
        .whereType<int>()
        .fold<int?>(null, (minVal, v) => minVal == null || v < minVal ? v : minVal);

    // Preserve older paginated history already loaded before reconnect.
    final preservedOlder = incomingMinSeq == null
        ? const <ChatRequest>[]
        : _requests
            .where(
              (r) =>
                  r.seq != null &&
                  r.seq! < incomingMinSeq &&
                  !incomingIds.contains(r.requestId),
            )
            .toList(growable: false);

    _requests = [...preservedOlder, ...incoming];
    _hasMore = preservedOlder.isNotEmpty ? _hasMore : snapshot.hasMore;
    _oldestSeq = preservedOlder.isNotEmpty
        ? preservedOlder.first.seq
        : snapshot.oldestSeq;
    _liveDraft = snapshot.draft;
    _liveActivity = snapshot.activity;
    _stoppingId = snapshot.stopping;
    _insertionTarget = snapshot.insertionTarget;
    if (snapshot.modelSelection != null) {
      _modelSelection = snapshot.modelSelection;
    }
    _initialLoaded = true;
    _errorBanner = null;
    unawaited(_cache.saveMessages(accountKey, targetThreadId, _requests));
    notifyListeners();
  }

  void _upsertRequest(
    String accountKey,
    String targetThreadId,
    ChatRequest req,
  ) {
    final index = _requests.indexWhere((r) => r.requestId == req.requestId);
    final next = List<ChatRequest>.of(_requests);
    if (index >= 0) {
      next[index] = req;
    } else {
      next.add(req);
    }
    _requests = next;

    if (req.status != 'running') {
      if (_liveDraft?.requestId == req.requestId ||
          _pendingDeltaRequestId == req.requestId) {
        _clearDeltaBuffer();
        _liveDraft = null;
      }
      if (_liveActivity?.requestId == req.requestId) {
        _liveActivity = null;
      }
      if (_stoppingId == req.requestId) {
        _stoppingId = null;
      }
    } else if (_pendingDeltaRequestId == req.requestId) {
      _clearDeltaBuffer();
      _liveDraft = null;
    }

    unawaited(_cache.saveMessages(accountKey, targetThreadId, _requests));
    notifyListeners();
  }

  void _appendDelta(String requestId, String chunk) {
    if (_liveActivity?.requestId == requestId) {
      _liveActivity = null;
    }
    if (_pendingDeltaRequestId != requestId) {
      _clearDeltaBuffer();
      _pendingDeltaRequestId = requestId;
      if (_liveDraft?.requestId == requestId) {
        _pendingDeltaText.write(_liveDraft!.text);
      }
    }
    _pendingDeltaText.write(chunk);

    if (_deltaFlushTimer != null) return;
    _deltaFlushTimer = Timer(const Duration(milliseconds: 60), () {
      _deltaFlushTimer = null;
      final id = _pendingDeltaRequestId;
      if (id == null) return;
      _liveDraft = LiveDraft(requestId: id, text: _pendingDeltaText.toString());
      notifyListeners();
    });
  }

  void _clearDeltaBuffer() {
    _deltaFlushTimer?.cancel();
    _deltaFlushTimer = null;
    _pendingDeltaRequestId = null;
    _pendingDeltaText.clear();
  }

  void _markAttachmentDeleted(
    String accountKey,
    String targetThreadId,
    String attachmentId,
  ) {
    var changed = false;
    final updated = _requests.map((req) {
      if (!req.attachments.any((a) => a.id == attachmentId)) return req;
      changed = true;
      return req.copyWith(
        attachments: req.attachments
            .map((a) => a.id == attachmentId ? a.copyWith(deleted: true) : a)
            .toList(growable: false),
      );
    }).toList(growable: false);
    if (changed) {
      _requests = updated;
      unawaited(_cache.saveMessages(accountKey, targetThreadId, _requests));
      notifyListeners();
    }
  }

  void _markOutputDeleted(
    String accountKey,
    String targetThreadId,
    String outputId,
  ) {
    var changed = false;
    final updated = _requests.map((req) {
      if (!req.outputs.any((o) => o.id == outputId)) return req;
      changed = true;
      return req.copyWith(
        outputs: req.outputs
            .map((o) => o.id == outputId ? o.copyWith(deleted: true) : o)
            .toList(growable: false),
      );
    }).toList(growable: false);
    if (changed) {
      _requests = updated;
      unawaited(_cache.saveMessages(accountKey, targetThreadId, _requests));
      notifyListeners();
    }
  }

  Future<void> refreshSnapshot() async {
    final accountKey = _activeAccountKey;
    final targetThreadId = _threadId;
    if (accountKey == null) return;
    try {
      final snapshot = await _authState.api.getThreadSnapshot(targetThreadId);
      if (_threadId != targetThreadId || _activeAccountKey != accountKey) {
        return;
      }
      _applySnapshot(accountKey, targetThreadId, snapshot);
    } on ApiException catch (e) {
      if (_threadId != targetThreadId) return;
      _errorBanner = e.message;
      _initialLoaded = true;
      notifyListeners();
    }
  }

  Future<void> loadOlderMessages() async {
    final accountKey = _activeAccountKey;
    final targetThreadId = _threadId;
    final before = _oldestSeq;
    if (accountKey == null || !_hasMore || _loadingMore || before == null) {
      return;
    }

    _loadingMore = true;
    notifyListeners();
    try {
      final page = await _authState.api.getThreadSnapshot(
        targetThreadId,
        before: before,
      );
      if (_threadId != targetThreadId || _activeAccountKey != accountKey) {
        return;
      }
      final existingIds = _requests.map((r) => r.requestId).toSet();
      final older = page.requests
          .where((r) => !existingIds.contains(r.requestId))
          .toList(growable: false);
      _requests = [...older, ..._requests];
      _hasMore = page.hasMore;
      _oldestSeq = page.oldestSeq;
      unawaited(_cache.saveMessages(accountKey, targetThreadId, _requests));
    } on ApiException catch (e) {
      _errorBanner = e.message;
    } finally {
      _loadingMore = false;
      notifyListeners();
    }
  }

  Future<bool> sendMessage(String text) async {
    final trimmed = text.trim();
    if (trimmed.isEmpty || _sending) return false;
    final accountKey = _activeAccountKey;
    final targetThreadId = _threadId;
    if (accountKey == null) return false;

    _sending = true;
    _errorBanner = null;
    notifyListeners();
    try {
      await _authState.api.sendMessage(
        targetThreadId,
        requestId: generateRequestToken(),
        text: text,
      );
      unawaited(_cache.saveDraft(accountKey, targetThreadId, ''));
      if (!enableSse) {
        await refreshSnapshot();
      }
      return true;
    } on ApiException catch (e) {
      _errorBanner = e.message;
      return false;
    } finally {
      _sending = false;
      notifyListeners();
    }
  }

  Future<void> stopActiveReply() async {
    final runningId = activeRunningRequestId;
    if (runningId == null || _stoppingId == runningId) return;
    _errorBanner = null;
    try {
      await _authState.api.stopReply(_threadId, requestId: runningId);
      _stoppingId = runningId;
      notifyListeners();
    } on ApiException catch (e) {
      _errorBanner = e.message;
      notifyListeners();
    }
  }

  Future<void> promoteQueuedToInsert(String queuedRequestId) async {
    final target = _insertionTarget ?? activeRunningRequestId;
    if (target == null) return;
    _errorBanner = null;
    try {
      await _authState.api.insertQueued(
        _threadId,
        requestId: target,
        queuedRequestId: queuedRequestId,
      );
      if (!enableSse) {
        await refreshSnapshot();
      }
    } on ApiException catch (e) {
      _errorBanner = e.message;
      notifyListeners();
    }
  }

  Future<ApiException?> resendRequest(
    ChatRequest source, {
    bool includeAttachments = true,
  }) async {
    _errorBanner = null;
    try {
      await _authState.api.resendMessage(
        _threadId,
        requestId: generateRequestToken(),
        sourceRequestId: source.requestId,
        includeAttachments: includeAttachments,
      );
      if (!enableSse) {
        await refreshSnapshot();
      }
      return null;
    } on ApiException catch (e) {
      if (e.code != 'attachments_deleted') {
        _errorBanner = e.message;
        notifyListeners();
      }
      return e;
    }
  }

  Future<void> updateModelSelection({
    required String modelKey,
    String? thinkingLevel,
  }) async {
    _errorBanner = null;
    try {
      final updated = await _authState.api.setThreadModel(
        _threadId,
        modelKey: modelKey,
        thinkingLevel: thinkingLevel,
      );
      _modelSelection = updated;
      notifyListeners();
    } on ApiException catch (e) {
      _errorBanner = e.message;
      notifyListeners();
    }
  }

  void saveDraftDebounced(String text) {
    final accountKey = _activeAccountKey;
    final targetThreadId = _threadId;
    if (accountKey == null) return;
    _draftSaveTimer?.cancel();
    _draftSaveTimer = Timer(const Duration(milliseconds: 250), () {
      unawaited(_cache.saveDraft(accountKey, targetThreadId, text));
    });
  }

  void clearError() {
    if (_errorBanner == null) return;
    _errorBanner = null;
    notifyListeners();
  }

  Future<void> _closeSse() async {
    final current = _sse;
    _sse = null;
    if (current != null) {
      await current.close();
    }
  }

  @override
  void dispose() {
    _authState.removeListener(_onAuthChanged);
    _draftSaveTimer?.cancel();
    _clearDeltaBuffer();
    unawaited(_closeSse());
    super.dispose();
  }
}
