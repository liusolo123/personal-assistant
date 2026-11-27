import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';

import '../common/api_client.dart';
import '../common/app_config.dart';
import '../common/attachment_utils.dart';
import '../common/cache_db.dart';
import '../common/formatters.dart';
import '../common/native_bridge.dart';
import '../common/sse_client.dart';
import '../models/chat_models.dart';
import '../models/thread_models.dart';
import 'auth_state.dart';

enum StagedUploadState { uploading, uploaded, failed }

class StagedAttachment {
  const StagedAttachment({
    required this.id,
    required this.localPath,
    required this.name,
    required this.format,
    required this.size,
    required this.state,
    this.error,
  });

  final String id;
  final String localPath;
  final String name;
  final String format;
  final int size;
  final StagedUploadState state;
  final String? error;

  bool get isImage => AttachmentUtils.isImageFormat(format);

  StagedAttachment copyWith({
    StagedUploadState? state,
    String? error,
    bool clearError = false,
  }) {
    return StagedAttachment(
      id: id,
      localPath: localPath,
      name: name,
      format: format,
      size: size,
      state: state ?? this.state,
      error: clearError ? null : (error ?? this.error),
    );
  }
}

class LocalFileSelection {
  const LocalFileSelection({
    required this.path,
    required this.name,
    required this.size,
  });

  final String path;
  final String name;
  final int size;
}

class ChatState extends ChangeNotifier {
  ChatState({
    required this._authState,
    required this._cache,
    this.nativeBridge = const NativeBridge(),
    this.enableSse = true,
  }) {
    _authState.addListener(_onAuthChanged);
  }

  final AuthState _authState;
  final CacheStore _cache;
  final NativeBridge nativeBridge;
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

  String? _draftRequestId;
  List<StagedAttachment> _stagedAttachments = const [];
  bool _hasShareBanner = false;
  final Set<String> _busyFileIds = <String>{};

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

  List<StagedAttachment> get stagedAttachments => _stagedAttachments;
  bool get hasShareBanner => _hasShareBanner;
  bool get hasUploadingAttachments =>
      _stagedAttachments.any((a) => a.state == StagedUploadState.uploading);
  bool get hasUploadedAttachments =>
      _stagedAttachments.any((a) => a.state == StagedUploadState.uploaded);
  bool get hasFailedAttachments =>
      _stagedAttachments.any((a) => a.state == StagedUploadState.failed);
  bool get hasStagedImages => _stagedAttachments.any((a) => a.isImage);

  bool isFileBusy(String fileId) => _busyFileIds.contains(fileId);
  Map<String, String> authHeaders() => _authState.api.authHeaders();
  String attachmentUrl(String attachmentId) =>
      _authState.api.attachmentUrl(_threadId, attachmentId);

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
      _draftRequestId = null;
      _stagedAttachments = const [];
      _hasShareBanner = false;
      _busyFileIds.clear();
      notifyListeners();
    }
  }

  Future<String> openThread(
    String nextThreadId, {
    bool preserveStagedFiles = false,
  }) async {
    final accountKey = _currentAccountKey;
    if (accountKey == null) return '';

    final switching =
        _threadId != nextThreadId || _activeAccountKey != accountKey;
    final previousThreadId = _threadId;
    final previousDraftId = _draftRequestId;
    final previousStaged = List<StagedAttachment>.of(_stagedAttachments);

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

      if (previousDraftId != null && previousStaged.isNotEmpty) {
        for (final item in previousStaged) {
          if (item.state == StagedUploadState.uploaded) {
            unawaited(
              _authState.api
                  .deleteAttachment(
                    previousThreadId,
                    attachmentId: item.id,
                    draftRequestId: previousDraftId,
                  )
                  .catchError((_) {}),
            );
          }
        }
      }
      _draftRequestId = null;
      _stagedAttachments = const [];
      if (!preserveStagedFiles) {
        _hasShareBanner = false;
      }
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

    if (switching && preserveStagedFiles && previousStaged.isNotEmpty) {
      await addLocalFiles(
        previousStaged
            .map(
              (f) => LocalFileSelection(
                path: f.localPath,
                name: f.name,
                size: f.size,
              ),
            )
            .toList(growable: false),
      );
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
        .fold<int?>(
          null,
          (minVal, v) => minVal == null || v < minVal ? v : minVal,
        );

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

  Future<void> addLocalFiles(List<LocalFileSelection> files) async {
    if (files.isEmpty) return;
    _errorBanner = null;
    _draftRequestId ??= generateRequestToken();
    final draftId = _draftRequestId!;
    final targetThreadId = _threadId;

    var currentTotal =
        _stagedAttachments.fold<int>(0, (sum, item) => sum + item.size);
    final toUpload = <StagedAttachment>[];

    for (final file in files) {
      final format = AttachmentUtils.formatFromFileName(file.name);
      if (format == null) {
        _errorBanner = '不支持的文件类型：${file.name}（支持 PNG/JPG/WEBP/PDF/DOCX/XLSX/PPTX/MD）';
        continue;
      }
      final maxSingle = AttachmentUtils.maxBytesForFormat(format);
      if (file.size <= 0) {
        _errorBanner = '文件为空：${file.name}';
        continue;
      }
      if (file.size > maxSingle) {
        final limitLabel = AttachmentUtils.isImageFormat(format) ? '5 MiB' : '20 MiB';
        _errorBanner = '${file.name} 超过单文件上限（$limitLabel）';
        continue;
      }
      if (currentTotal + file.size > AttachmentUtils.maxTotalBytes) {
        _errorBanner = '每条消息附件总量不能超过 50 MB';
        break;
      }
      currentTotal += file.size;
      toUpload.add(
        StagedAttachment(
          id: generateRequestToken(),
          localPath: file.path,
          name: file.name,
          format: format,
          size: file.size,
          state: StagedUploadState.uploading,
        ),
      );
    }

    if (toUpload.isEmpty) {
      notifyListeners();
      return;
    }

    _stagedAttachments = [..._stagedAttachments, ...toUpload];
    notifyListeners();

    for (final item in toUpload) {
      unawaited(_uploadSingle(targetThreadId, draftId, item));
    }
  }

  Future<void> _uploadSingle(
    String targetThreadId,
    String draftId,
    StagedAttachment item,
  ) async {
    try {
      await _authState.api.uploadAttachment(
        targetThreadId,
        attachmentId: item.id,
        draftRequestId: draftId,
        fileName: item.name,
        file: File(item.localPath),
      );
      if (_threadId != targetThreadId || _draftRequestId != draftId) return;
      _updateStagedItem(
        item.id,
        (old) => old.copyWith(state: StagedUploadState.uploaded, clearError: true),
      );
    } on ApiException catch (e) {
      if (_threadId != targetThreadId || _draftRequestId != draftId) return;
      _updateStagedItem(
        item.id,
        (old) => old.copyWith(state: StagedUploadState.failed, error: e.message),
      );
    } catch (_) {
      if (_threadId != targetThreadId || _draftRequestId != draftId) return;
      _updateStagedItem(
        item.id,
        (old) => old.copyWith(
          state: StagedUploadState.failed,
          error: '上传失败，点击重试',
        ),
      );
    }
  }

  void _updateStagedItem(
    String id,
    StagedAttachment Function(StagedAttachment old) updater,
  ) {
    final idx = _stagedAttachments.indexWhere((a) => a.id == id);
    if (idx < 0) return;
    final next = List<StagedAttachment>.of(_stagedAttachments);
    next[idx] = updater(next[idx]);
    _stagedAttachments = next;
    notifyListeners();
  }

  Future<void> retryStagedAttachment(String attachmentId) async {
    final draftId = _draftRequestId;
    if (draftId == null) return;
    final idx = _stagedAttachments.indexWhere((a) => a.id == attachmentId);
    if (idx < 0) return;
    final item = _stagedAttachments[idx];
    _updateStagedItem(
      attachmentId,
      (old) => old.copyWith(state: StagedUploadState.uploading, clearError: true),
    );
    await _uploadSingle(_threadId, draftId, item);
  }

  Future<void> removeStagedAttachment(String attachmentId) async {
    final idx = _stagedAttachments.indexWhere((a) => a.id == attachmentId);
    if (idx < 0) return;
    final item = _stagedAttachments[idx];
    final draftId = _draftRequestId;
    _stagedAttachments = _stagedAttachments
        .where((a) => a.id != attachmentId)
        .toList(growable: false);
    if (_stagedAttachments.isEmpty) {
      _draftRequestId = null;
    }
    notifyListeners();

    if (draftId != null && item.state == StagedUploadState.uploaded) {
      try {
        await _authState.api.deleteAttachment(
          _threadId,
          attachmentId: attachmentId,
          draftRequestId: draftId,
        );
      } on ApiException {
        // Ignore cleanup failure; server expires stale drafts automatically.
      }
    }
  }

  Future<void> applyIncomingShareFiles(List<SharedFileItem> files) async {
    _hasShareBanner = true;
    notifyListeners();
    if (files.isNotEmpty) {
      await addLocalFiles(
        files
            .map(
              (f) => LocalFileSelection(
                path: f.path,
                name: f.name,
                size: f.size,
              ),
            )
            .toList(growable: false),
      );
    }
  }

  void dismissShareBanner() {
    if (!_hasShareBanner) return;
    _hasShareBanner = false;
    notifyListeners();
  }

  Future<bool> sendMessage(
    String text, {
    bool modelSupportsImages = true,
  }) async {
    final trimmed = text.trim();
    final uploaded = _stagedAttachments
        .where((a) => a.state == StagedUploadState.uploaded)
        .toList(growable: false);

    if ((trimmed.isEmpty && uploaded.isEmpty) || _sending) return false;
    if (hasUploadingAttachments) {
      _errorBanner = '附件正在上传中，请稍候再发送。';
      notifyListeners();
      return false;
    }
    if (hasFailedAttachments) {
      _errorBanner = '存在上传失败的附件，请先重试或移除后再发送。';
      notifyListeners();
      return false;
    }
    if (uploaded.any((a) => a.isImage) && !modelSupportsImages) {
      _errorBanner = '当前模型不支持图片输入，请切换支持图片的模型或移除图片。';
      notifyListeners();
      return false;
    }

    final accountKey = _activeAccountKey;
    final targetThreadId = _threadId;
    if (accountKey == null) return false;

    final requestId =
        uploaded.isNotEmpty ? (_draftRequestId ?? generateRequestToken()) : generateRequestToken();
    final digest = uploaded.isNotEmpty
        ? AttachmentUtils.computeAttachmentDigest(uploaded.map((a) => a.id))
        : null;

    _sending = true;
    _errorBanner = null;
    notifyListeners();
    try {
      await _authState.api.sendMessage(
        targetThreadId,
        requestId: requestId,
        text: text,
        attachmentDigest: digest,
      );
      _draftRequestId = null;
      _stagedAttachments = const [];
      _hasShareBanner = false;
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

  Future<void> deleteHistoryAttachment(String attachmentId) async {
    _errorBanner = null;
    try {
      await _authState.api.deleteAttachment(
        _threadId,
        attachmentId: attachmentId,
      );
      final accountKey = _activeAccountKey;
      if (accountKey != null) {
        _markAttachmentDeleted(accountKey, _threadId, attachmentId);
      }
    } on ApiException catch (e) {
      _errorBanner = e.message;
      notifyListeners();
    }
  }

  Future<void> deleteOutputFile(String outputId) async {
    _errorBanner = null;
    try {
      await _authState.api.deleteOutput(_threadId, outputId: outputId);
      final accountKey = _activeAccountKey;
      if (accountKey != null) {
        _markOutputDeleted(accountKey, _threadId, outputId);
      }
    } on ApiException catch (e) {
      _errorBanner = e.message;
      notifyListeners();
    }
  }

  Future<void> downloadAndOpenAttachment(HistoryAttachment file) async {
    if (file.deleted || _busyFileIds.contains(file.id)) return;
    _busyFileIds.add(file.id);
    _errorBanner = null;
    notifyListeners();
    try {
      final localPath = await _downloadPath(file.id, file.name);
      await _authState.api.downloadAttachment(
        _threadId,
        attachmentId: file.id,
        savePath: localPath,
      );
      await nativeBridge.openFile(
        path: localPath,
        mimeType: AttachmentUtils.mimeTypeForFormat(file.format),
      );
    } on ApiException catch (e) {
      _errorBanner = e.message;
    } catch (e) {
      _errorBanner = '无法打开附件：$e';
    } finally {
      _busyFileIds.remove(file.id);
      notifyListeners();
    }
  }

  Future<void> downloadAndOpenOutput(OutputFileItem file) async {
    if (file.deleted || _busyFileIds.contains(file.id)) return;
    _busyFileIds.add(file.id);
    _errorBanner = null;
    notifyListeners();
    try {
      final localPath = await _downloadPath(file.id, file.name);
      await _authState.api.downloadOutput(
        _threadId,
        outputId: file.id,
        savePath: localPath,
      );
      await nativeBridge.openFile(
        path: localPath,
        mimeType: AttachmentUtils.mimeTypeForFormat(file.format),
      );
    } on ApiException catch (e) {
      _errorBanner = e.message;
    } catch (e) {
      _errorBanner = '无法打开产出文件：$e';
    } finally {
      _busyFileIds.remove(file.id);
      notifyListeners();
    }
  }

  Future<void> downloadAndShareOutput(OutputFileItem file) async {
    if (file.deleted || _busyFileIds.contains(file.id)) return;
    _busyFileIds.add(file.id);
    _errorBanner = null;
    notifyListeners();
    try {
      final localPath = await _downloadPath(file.id, file.name);
      await _authState.api.downloadOutput(
        _threadId,
        outputId: file.id,
        savePath: localPath,
      );
      await nativeBridge.shareFile(
        path: localPath,
        mimeType: AttachmentUtils.mimeTypeForFormat(file.format),
        title: file.name,
      );
    } on ApiException catch (e) {
      _errorBanner = e.message;
    } catch (e) {
      _errorBanner = '无法分享产出文件：$e';
    } finally {
      _busyFileIds.remove(file.id);
      notifyListeners();
    }
  }

  Future<String> _downloadPath(String id, String fileName) async {
    final dir = await getTemporaryDirectory();
    final targetDir = Directory(p.join(dir.path, 'assistant_files'));
    if (!targetDir.existsSync()) {
      await targetDir.create(recursive: true);
    }
    final safeName = fileName.replaceAll(RegExp(r'[\\/:*?"<>|]'), '_');
    return p.join(targetDir.path, '${id}_$safeName');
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
