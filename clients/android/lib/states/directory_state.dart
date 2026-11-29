import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';

import '../common/api_client.dart';
import '../common/cache_db.dart';
import '../common/sse_client.dart';
import '../models/persona_models.dart';
import '../models/thread_models.dart';
import '../models/voice_models.dart';
import 'auth_state.dart';

class DirectoryState extends ChangeNotifier {
  DirectoryState({
    required this._authState,
    required this._cache,
    this.onTasksChanged,
    this.enableSse = true,
  }) {
    _authState.addListener(_onAuthChanged);
    _onAuthChanged();
  }

  final AuthState _authState;
  final CacheStore _cache;
  final VoidCallback? onTasksChanged;
  final bool enableSse;

  String? _activeAccountKey;
  SseClient? _sse;
  SseConnectionState _connectionState = SseConnectionState.disconnected;

  List<ThreadRow> _threads = const [
    ThreadRow(id: 'main', title: '主会话', state: 'active'),
  ];
  PublicModelsState _models = const PublicModelsState();
  NotificationSummary _notifications = const NotificationSummary();
  VoiceStatus _voiceStatus = const VoiceStatus();
  PersonaSnapshot? _persona;
  int _panelTabIndex = 0;

  SseConnectionState get connectionState => _connectionState;
  List<ThreadRow> get threads => _threads;
  PublicModelsState get models => _models;
  NotificationSummary get notifications => _notifications;
  VoiceStatus get voiceStatus => _voiceStatus;
  PersonaSnapshot? get persona => _persona;

  /// The last assistant-panel tab opened in this account session.
  int get panelTabIndex => _panelTabIndex;

  void setPanelTabIndex(int index) {
    final next = index < 0 ? 0 : (index > 2 ? 2 : index);
    if (next == _panelTabIndex) return;
    _panelTabIndex = next;
    notifyListeners();
  }

  /// The label shown for the assistant in UI copy: the custom name, or the
  /// generic「助理」 when the account has not set one.
  String get assistantName {
    final custom = _persona?.fields.assistantName.trim() ?? '';
    return custom.isEmpty ? '助理' : custom;
  }

  List<ThreadRow> get activeThreads {
    final main = _threads.where((t) => t.isMain).toList();
    final side = _threads
        .where((t) => !t.isMain && t.isActive)
        .toList()
      ..sort((a, b) => b.updatedAt.compareTo(a.updatedAt));
    return [
      if (main.isNotEmpty) ...main else const ThreadRow(id: 'main', title: '主会话', state: 'active'),
      ...side,
    ];
  }

  List<ThreadRow> get proposedThreads {
    return _threads.where((t) => t.isProposed).toList()
      ..sort((a, b) => b.updatedAt.compareTo(a.updatedAt));
  }

  List<ThreadRow> get archivedThreads {
    return _threads.where((t) => t.isArchived).toList()
      ..sort((a, b) => b.updatedAt.compareTo(a.updatedAt));
  }

  ThreadRow? threadById(String id) {
    for (final t in _threads) {
      if (t.id == id) return t;
    }
    return null;
  }

  void _onAuthChanged() {
    final session = _authState.session;
    final nextKey =
        session == null ? null : '${session.serverUrl}|${session.username}';
    if (nextKey == _activeAccountKey) return;

    final previousKey = _activeAccountKey;
    _activeAccountKey = nextKey;
    _panelTabIndex = 0;
    unawaited(_closeSse());

    if (nextKey == null) {
      if (previousKey != null) {
        unawaited(_cache.clearAccount(previousKey));
      }
      _threads = const [ThreadRow(id: 'main', title: '主会话', state: 'active')];
      _models = const PublicModelsState();
      _notifications = const NotificationSummary();
      _voiceStatus = const VoiceStatus();
      _persona = null;
      _connectionState = SseConnectionState.disconnected;
      notifyListeners();
      return;
    }

    unawaited(_bootstrap(nextKey));
  }

  Future<void> _bootstrap(String accountKey) async {
    final cachedThreads = await _cache.readThreads(accountKey);
    final cachedModels = await _cache.readModels(accountKey);
    if (_activeAccountKey != accountKey) return;
    if (cachedThreads.isNotEmpty) {
      _threads = cachedThreads;
    }
    if (cachedModels != null) {
      _models = cachedModels;
    }
    notifyListeners();

    if (enableSse) {
      _startSse(accountKey);
      unawaited(refreshVoiceStatus());
    } else {
      await refreshAll();
    }
  }

  Future<void> refreshVoiceStatus() async {
    final accountKey = _activeAccountKey;
    if (accountKey == null) return;
    try {
      final status = await _authState.api.getVoiceStatus();
      if (_activeAccountKey != accountKey) return;
      _voiceStatus = status;
      notifyListeners();
    } on ApiException {
      // Ignore transient voice status probe failure.
    }
  }

  void _startSse(String accountKey) {
    unawaited(_closeSse());
    final client = SseClient(
      uriProvider: () => _authState.api.buildClientEventsUri(),
      headersProvider: () => _authState.api.authHeaders(),
      onStateChange: (state) {
        if (_activeAccountKey != accountKey) return;
        _connectionState = state;
        notifyListeners();
      },
      onUnauthorized: _authState.handleUnauthorized,
      onEvent: (event) {
        if (_activeAccountKey != accountKey) return;
        _handleSseEvent(accountKey, event);
      },
    );
    _sse = client;
    client.start();
  }

  void _handleSseEvent(String accountKey, SseEvent event) {
    try {
      final decoded = jsonDecode(event.data);
      switch (event.event) {
        case 'ready':
          if (decoded is Map<String, dynamic>) {
            final rawThreads = decoded['threads'];
            if (rawThreads is List) {
              _threads = rawThreads
                  .whereType<Map<String, dynamic>>()
                  .map(ThreadRow.fromJson)
                  .toList(growable: false);
              unawaited(_cache.saveThreads(accountKey, _threads));
            }
            final rawModels = decoded['models'];
            if (rawModels is Map<String, dynamic>) {
              _models = PublicModelsState.fromJson(rawModels);
              unawaited(_cache.saveModels(accountKey, _models));
            }
            final rawPersona = decoded['persona'];
            if (rawPersona is Map<String, dynamic>) {
              _persona = PersonaSnapshot.fromJson(rawPersona);
            }
            _notifications = NotificationSummary.fromJson(decoded);
            notifyListeners();
            onTasksChanged?.call();
          }
        case 'tasks':
          onTasksChanged?.call();
        case 'directory':
          if (decoded is List) {
            _threads = decoded
                .whereType<Map<String, dynamic>>()
                .map(ThreadRow.fromJson)
                .toList(growable: false);
            unawaited(_cache.saveThreads(accountKey, _threads));
            notifyListeners();
          }
        case 'models':
          if (decoded is Map<String, dynamic>) {
            _models = PublicModelsState.fromJson(decoded);
            unawaited(_cache.saveModels(accountKey, _models));
            notifyListeners();
          }
        case 'persona':
          if (decoded is Map<String, dynamic>) {
            _persona = PersonaSnapshot.fromJson(decoded);
            notifyListeners();
          }
        case 'notifications_summary':
          if (decoded is Map<String, dynamic>) {
            _notifications = NotificationSummary.fromJson(decoded);
            notifyListeners();
          }
        default:
          break;
      }
    } catch (_) {
      // Ignore malformed SSE payload.
    }
  }

  /// Applies one decoded aggregate event to the current account's visible state.
  void applyClientEvent(SseEvent event) {
    final accountKey = _activeAccountKey;
    if (accountKey == null) return;
    _handleSseEvent(accountKey, event);
  }

  Future<void> refreshAll() async {
    final accountKey = _activeAccountKey;
    if (accountKey == null) return;
    try {
      final results = await Future.wait<Object?>([
        _authState.api.listThreads(),
        _authState.api.getModels(),
        _authState.api.getNotifications(),
        _fetchPersona(),
      ]);
      if (_activeAccountKey != accountKey) return;
      _threads = results[0] as List<ThreadRow>;
      _models = results[1] as PublicModelsState;
      _notifications = results[2] as NotificationSummary;
      final persona = results[3] as PersonaSnapshot?;
      if (persona != null) {
        _persona = persona;
      }
      unawaited(_cache.saveThreads(accountKey, _threads));
      unawaited(_cache.saveModels(accountKey, _models));
      notifyListeners();
      await refreshVoiceStatus();
    } on ApiException {
      // Offline or transient failure: keep cached data visible.
    }
  }

  Future<PersonaSnapshot?> _fetchPersona() async {
    try {
      return await _authState.api.getPersona();
    } on ApiException {
      return null;
    }
  }

  /// Reloads the persona snapshot; keeps the previous one on transient failure.
  Future<void> refreshPersona() async {
    final accountKey = _activeAccountKey;
    if (accountKey == null) return;
    final persona = await _fetchPersona();
    if (_activeAccountKey != accountKey || persona == null) return;
    _persona = persona;
    notifyListeners();
  }

  Future<PersonaSnapshot> savePersona(PersonaFields fields) async {
    final updated = await _authState.api.savePersona(
      fields,
      version: _persona?.version,
    );
    _persona = updated;
    notifyListeners();
    return updated;
  }

  Future<PersonaSnapshot> confirmPersonaDraft(String draftId) async {
    final updated = await _authState.api.confirmPersonaDraft(draftId);
    _persona = updated;
    notifyListeners();
    return updated;
  }

  Future<String> createThread(String title) async {
    final id = await _authState.api.createThread(title.trim());
    if (!enableSse) {
      await refreshAll();
    }
    return id;
  }

  Future<void> renameThread(String threadId, String title) async {
    await _authState.api.renameThread(threadId, title.trim());
    if (!enableSse) {
      await refreshAll();
    }
  }

  Future<void> archiveThread(String threadId) async {
    await _authState.api.archiveThread(threadId);
    if (!enableSse) {
      await refreshAll();
    }
  }

  Future<void> restoreThread(String threadId) async {
    await _authState.api.restoreThread(threadId);
    if (!enableSse) {
      await refreshAll();
    }
  }

  Future<void> confirmThread(String threadId) async {
    await _authState.api.confirmThread(threadId);
    if (!enableSse) {
      await refreshAll();
    }
  }

  Future<void> markThreadRead(String threadId) async {
    if (_notifications.unreadFor(threadId) <= 0) return;
    try {
      final updated = await _authState.api.markThreadNotificationsRead(threadId);
      _notifications = updated;
      notifyListeners();
    } on ApiException {
      // Ignore transient mark-read failure.
    }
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
    unawaited(_closeSse());
    super.dispose();
  }
}
