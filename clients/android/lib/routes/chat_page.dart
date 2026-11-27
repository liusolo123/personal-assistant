import 'dart:async';
import 'dart:io';
import 'dart:ui';

import 'package:file_picker/file_picker.dart';
import 'package:go_router/go_router.dart';
import 'package:image_picker/image_picker.dart';
import 'package:material_ui/material_ui.dart';
import 'package:path/path.dart' as p;
import 'package:provider/provider.dart';

import '../common/api_client.dart';
import '../common/app_config.dart';
import '../common/app_theme.dart';
import '../common/attachment_utils.dart';
import '../common/native_bridge.dart';
import '../common/sse_client.dart';
import '../models/chat_models.dart';
import '../routes/image_preview_page.dart';
import '../states/chat_state.dart';
import '../states/directory_state.dart';
import '../widgets/app_banner.dart';
import '../widgets/chat_composer.dart';
import '../widgets/message_bubble.dart';
import '../widgets/thread_drawer.dart';

class ChatPage extends StatefulWidget {
  const ChatPage({
    super.key,
    required this.threadId,
  });

  final String threadId;

  @override
  State<ChatPage> createState() => _ChatPageState();
}

class _ChatPageState extends State<ChatPage>
    with SingleTickerProviderStateMixin {
  final TextEditingController _inputController = TextEditingController();
  final ScrollController _scrollController = ScrollController();
  final ImagePicker _imagePicker = ImagePicker();
  late final AnimationController _drawerController;
  late final Animation<double> _drawerAnimation;
  StreamSubscription<IncomingSharePayload>? _shareSub;

  bool _stickToBottom = true;
  int _lastRequestCount = 0;
  String _lastDraftText = '';
  double _lastBottomInset = 0;
  bool _pendingPreserveShareOnSwitch = false;
  String? _pendingShareDraftText;

  bool get _isDrawerOpen => _drawerController.value > 0.5;

  @override
  void initState() {
    super.initState();
    _drawerController = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 240),
    );
    _drawerAnimation = CurvedAnimation(
      parent: _drawerController,
      curve: const Cubic(0.32, 0.72, 0, 1),
      reverseCurve: const Cubic(0.32, 0.72, 0, 1),
    );
    _scrollController.addListener(_onScroll);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      _openThread(widget.threadId);
      _initShareListener();
    });
  }

  void _openDrawer() {
    FocusScope.of(context).unfocus();
    _drawerController.forward();
  }

  void _closeDrawer() {
    FocusScope.of(context).unfocus();
    _drawerController.reverse();
  }

  void _toggleDrawer() {
    if (_isDrawerOpen) {
      _closeDrawer();
    } else {
      _openDrawer();
    }
  }

  @override
  void didUpdateWidget(covariant ChatPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.threadId != widget.threadId) {
      _stickToBottom = true;
      _lastRequestCount = 0;
      _lastDraftText = '';
      final preserve = _pendingPreserveShareOnSwitch;
      final carriedText = _pendingShareDraftText;
      _pendingPreserveShareOnSwitch = false;
      _pendingShareDraftText = null;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) return;
        _openThread(
          widget.threadId,
          preserveStagedFiles: preserve,
          overrideDraftText: carriedText,
        );
      });
    }
  }

  @override
  void dispose() {
    unawaited(_shareSub?.cancel());
    _drawerController.dispose();
    _scrollController.removeListener(_onScroll);
    _scrollController.dispose();
    _inputController.dispose();
    super.dispose();
  }

  void _initShareListener() {
    final bridge = context.read<ChatState>().nativeBridge;
    unawaited(
      bridge.consumeInitialShare().then((payload) {
        if (payload != null && mounted) {
          _handleIncomingShare(payload);
        }
      }),
    );
    _shareSub = bridge.shareStream().listen((payload) {
      if (mounted) {
        _handleIncomingShare(payload);
      }
    });
  }

  Future<void> _handleIncomingShare(IncomingSharePayload payload) async {
    if (payload.isEmpty) return;
    if (widget.threadId != AppConfig.mainThreadId) {
      context.go('/chat/${AppConfig.mainThreadId}');
      await Future<void>.delayed(const Duration(milliseconds: 50));
      if (!mounted) return;
    }
    final chat = context.read<ChatState>();
    if (payload.text != null && payload.text!.trim().isNotEmpty) {
      final existing = _inputController.text.trim();
      final merged = existing.isEmpty
          ? payload.text!.trim()
          : '$existing\n${payload.text!.trim()}';
      _inputController.value = TextEditingValue(
        text: merged,
        selection: TextSelection.collapsed(offset: merged.length),
      );
      chat.saveDraftDebounced(merged);
    }
    await chat.applyIncomingShareFiles(payload.files);
  }

  Future<void> _openThread(
    String threadId, {
    bool preserveStagedFiles = false,
    String? overrideDraftText,
  }) async {
    final chat = context.read<ChatState>();
    final directory = context.read<DirectoryState>();
    final draft = await chat.openThread(
      threadId,
      preserveStagedFiles: preserveStagedFiles,
    );
    if (!mounted || widget.threadId != threadId) return;
    final nextText = overrideDraftText ?? draft;
    _inputController.value = TextEditingValue(
      text: nextText,
      selection: TextSelection.collapsed(offset: nextText.length),
    );
    if (overrideDraftText != null) {
      chat.saveDraftDebounced(overrideDraftText);
    }
    unawaited(directory.markThreadRead(threadId));
    _scheduleScrollToBottom(jump: true);
  }

  void _onScroll() {
    if (!_scrollController.hasClients) return;
    final pos = _scrollController.position;
    final nearBottom = (pos.maxScrollExtent - pos.pixels) <= 80;
    if (nearBottom != _stickToBottom) {
      setState(() {
        _stickToBottom = nearBottom;
      });
    }
  }

  void _scheduleScrollToBottom({bool jump = false}) {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_scrollController.hasClients) return;
      final target = _scrollController.position.maxScrollExtent;
      if (jump) {
        _scrollController.jumpTo(target);
      } else {
        _scrollController.animateTo(
          target,
          duration: const Duration(milliseconds: 180),
          curve: Curves.easeOut,
        );
      }
    });
  }

  Future<void> _handlePickGallery() async {
    try {
      final picked = await _imagePicker.pickMultiImage();
      if (picked.isEmpty || !mounted) return;
      final selections = <LocalFileSelection>[];
      for (final xfile in picked) {
        final file = File(xfile.path);
        final size = await file.length();
        selections.add(
          LocalFileSelection(
            path: xfile.path,
            name: xfile.name.isNotEmpty ? xfile.name : p.basename(xfile.path),
            size: size,
          ),
        );
      }
      if (!mounted) return;
      await context.read<ChatState>().addLocalFiles(selections);
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text('选择图片失败：$e')));
    }
  }

  Future<void> _handleTakePhoto() async {
    try {
      final photo = await _imagePicker.pickImage(source: ImageSource.camera);
      if (photo == null || !mounted) return;
      final size = await File(photo.path).length();
      if (!mounted) return;
      await context.read<ChatState>().addLocalFiles([
        LocalFileSelection(
          path: photo.path,
          name: photo.name.isNotEmpty ? photo.name : p.basename(photo.path),
          size: size,
        ),
      ]);
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text('拍照失败：$e')));
    }
  }

  Future<void> _handlePickDocuments() async {
    try {
      final pickedFiles = await FilePicker.pickFiles(
        type: FileType.custom,
        allowedExtensions: AttachmentUtils.allowedDocumentExtensions,
      );
      if (pickedFiles.isEmpty || !mounted) return;
      final selections = <LocalFileSelection>[];
      for (final f in pickedFiles) {
        final filePath = f.path;
        if (filePath == null || filePath.isEmpty) continue;
        final size = await File(filePath).length();
        selections.add(
          LocalFileSelection(
            path: filePath,
            name: f.name.isNotEmpty ? f.name : p.basename(filePath),
            size: size,
          ),
        );
      }
      if (!mounted) return;
      await context.read<ChatState>().addLocalFiles(selections);
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text('选择文档失败：$e')));
    }
  }

  Future<void> _handleSend() async {
    final text = _inputController.text;
    final chat = context.read<ChatState>();
    final directory = context.read<DirectoryState>();
    final effectiveKey =
        chat.modelSelection?.effectiveModelKey ?? directory.models.defaultModelKey;
    final effectiveModel = directory.models.findModel(effectiveKey);
    final supportsImages = effectiveModel?.supportsImages ?? true;

    _stickToBottom = true;
    final sent = await chat.sendMessage(
      text,
      modelSupportsImages: supportsImages,
    );
    if (!mounted) return;
    if (sent) {
      _inputController.clear();
      _scheduleScrollToBottom();
    }
  }

  Future<void> _handleResend(ChatRequest req) async {
    final chat = context.read<ChatState>();
    final error = await chat.resendRequest(req, includeAttachments: true);
    if (!mounted || error == null) return;
    if (error.code == 'attachments_deleted' && error.hasText == true) {
      final textOnly = await showDialog<bool>(
        context: context,
        builder: (context) {
          return AlertDialog(
            title: const Text('附件原件已删除'),
            content: Text(error.message),
            actions: [
              TextButton(
                onPressed: () => Navigator.of(context).pop(false),
                child: const Text('取消'),
              ),
              FilledButton(
                onPressed: () => Navigator.of(context).pop(true),
                child: const Text('仅重发文字'),
              ),
            ],
          );
        },
      );
      if (textOnly == true && mounted) {
        await chat.resendRequest(req, includeAttachments: false);
      }
    }
  }

  Future<void> _confirmDeleteAttachment(HistoryAttachment file) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) {
        return AlertDialog(
          title: const Text('删除附件原件'),
          content: Text('确定删除「${file.name}」的原件吗？删除后无法再下载或重发该附件。'),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(context).pop(false),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () => Navigator.of(context).pop(true),
              style: FilledButton.styleFrom(
                backgroundColor: AppTheme.paletteOf(context).warning,
                foregroundColor: Colors.white,
              ),
              child: const Text('确认删除'),
            ),
          ],
        );
      },
    );
    if (confirmed == true && mounted) {
      await context.read<ChatState>().deleteHistoryAttachment(file.id);
    }
  }

  Future<void> _confirmDeleteOutput(OutputFileItem file) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) {
        return AlertDialog(
          title: const Text('删除产出文件原件'),
          content: Text('确定删除「${file.name}」的原件吗？删除后无法再下载打开。'),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(context).pop(false),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () => Navigator.of(context).pop(true),
              style: FilledButton.styleFrom(
                backgroundColor: AppTheme.paletteOf(context).warning,
                foregroundColor: Colors.white,
              ),
              child: const Text('确认删除'),
            ),
          ],
        );
      },
    );
    if (confirmed == true && mounted) {
      await context.read<ChatState>().deleteOutputFile(file.id);
    }
  }

  Future<void> _handleRestoreThread() async {
    try {
      await context.read<DirectoryState>().restoreThread(widget.threadId);
    } on ApiException catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(e.message)));
    }
  }

  Future<void> _handleOpenVoiceCall() async {
    FocusScope.of(context).unfocus();
    final chatState = context.read<ChatState>();
    final directoryState = context.read<DirectoryState>();
    await context.push('/voice/${widget.threadId}');
    if (!mounted) return;
    await chatState.refreshSnapshot();
    if (!mounted) return;
    unawaited(directoryState.markThreadRead(widget.threadId));
  }

  @override
  Widget build(BuildContext context) {
    final palette = AppTheme.paletteOf(context);
    final directory = context.watch<DirectoryState>();
    final chat = context.watch<ChatState>();

    final currentThread = directory.threadById(widget.threadId);
    final title = currentThread?.title ??
        (widget.threadId == AppConfig.mainThreadId ? '主会话' : '旁聊');
    final isArchived = currentThread?.isArchived ?? false;
    final showVoiceCallButton = directory.voiceStatus.enabled && !isArchived;

    final unreadCount = directory.notifications.unreadFor(widget.threadId);
    if (unreadCount > 0) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) {
          unawaited(
            context.read<DirectoryState>().markThreadRead(widget.threadId),
          );
        }
      });
    }

    final bottomInset = MediaQuery.viewInsetsOf(context).bottom;
    final draftText = chat.liveDraft?.text ?? '';
    final shouldAutoScroll = _stickToBottom &&
        (chat.requests.length != _lastRequestCount ||
            draftText != _lastDraftText ||
            bottomInset > _lastBottomInset);
    _lastRequestCount = chat.requests.length;
    _lastDraftText = draftText;
    _lastBottomInset = bottomInset;

    if (shouldAutoScroll && chat.requests.isNotEmpty) {
      _scheduleScrollToBottom(jump: draftText.isNotEmpty);
    }

    final totalUnreadOther = directory.notifications.unreadTotal;
    final activeRunningId = chat.activeRunningRequestId;
    final canPromoteBase =
        chat.insertionTarget != null || activeRunningId != null;
    final safeTop = MediaQuery.paddingOf(context).top;
    final screenWidth = MediaQuery.sizeOf(context).width;
    final drawerWidth = (screenWidth - 66.0).clamp(240.0, 340.0);
    final openToggleLeft = drawerWidth + (screenWidth - drawerWidth - 40.0) / 2;
    final isDark = Theme.of(context).brightness == Brightness.dark;

    return AnimatedBuilder(
      animation: _drawerAnimation,
      builder: (context, child) {
        final t = _drawerAnimation.value;
        final drawerVisible = t > 0.001;
        final isOpen = t > 0.5;
        final toggleLeft = lerpDouble(14.0, openToggleLeft, t)!;

        return PopScope(
          canPop: !drawerVisible,
          onPopInvokedWithResult: (didPop, _) {
            if (!didPop && drawerVisible) {
              _closeDrawer();
            }
          },
          child: Scaffold(
            backgroundColor: palette.paper,
            resizeToAvoidBottomInset: true,
            body: Stack(
              children: [
                child!,
                if (drawerVisible)
                  Positioned.fill(
                    child: GestureDetector(
                      behavior: HitTestBehavior.opaque,
                      onTap: _closeDrawer,
                      onHorizontalDragUpdate: (details) {
                        final delta = (details.primaryDelta ?? 0) / drawerWidth;
                        _drawerController.value =
                            (_drawerController.value + delta).clamp(0.0, 1.0);
                      },
                      onHorizontalDragEnd: (details) {
                        final vx = details.primaryVelocity ?? 0;
                        if (vx < -300 || _drawerController.value < 0.5) {
                          _closeDrawer();
                        } else {
                          _openDrawer();
                        }
                      },
                      child: ColoredBox(
                        color: (isDark
                                ? Colors.black
                                : const Color(0xFF0F1724))
                            .withValues(alpha: (isDark ? 0.60 : 0.42) * t),
                      ),
                    ),
                  ),
                if (drawerVisible)
                  Positioned(
                    top: 0,
                    bottom: 0,
                    left: -drawerWidth * (1.0 - t),
                    width: drawerWidth,
                    child: GestureDetector(
                      onHorizontalDragUpdate: (details) {
                        final delta = (details.primaryDelta ?? 0) / drawerWidth;
                        _drawerController.value =
                            (_drawerController.value + delta).clamp(0.0, 1.0);
                      },
                      onHorizontalDragEnd: (details) {
                        final vx = details.primaryVelocity ?? 0;
                        if (vx < -300 || _drawerController.value < 0.5) {
                          _closeDrawer();
                        } else {
                          _openDrawer();
                        }
                      },
                      child: DecoratedBox(
                        decoration: BoxDecoration(
                          boxShadow: [
                            BoxShadow(
                              color: Colors.black
                                  .withValues(alpha: (isDark ? 0.44 : 0.16) * t),
                              blurRadius: 32,
                              offset: const Offset(12, 0),
                            ),
                          ],
                        ),
                        child: ThreadDrawer(
                          currentThreadId: widget.threadId,
                          onSelectThread: (nextId) {
                            if (nextId != widget.threadId) {
                              context.go('/chat/$nextId');
                            }
                          },
                          onOpenSettings: () {
                            context.push('/settings');
                          },
                          onClose: _closeDrawer,
                        ),
                      ),
                    ),
                  ),
                Positioned(
                  top: safeTop + 10,
                  left: toggleLeft,
                  child: _FloatingGlassSurface(
                    borderRadius: BorderRadius.circular(20),
                    width: 40,
                    height: 40,
                    tooltip: isOpen ? '收起侧栏' : '会话列表',
                    buttonKey: const Key('open_drawer_button'),
                    onTap: _toggleDrawer,
                    child: Stack(
                      clipBehavior: Clip.none,
                      alignment: Alignment.center,
                      children: [
                        _SidebarToggleIcon(color: palette.ink),
                        if (!isOpen && totalUnreadOther > 0)
                          Positioned(
                            top: 5,
                            right: 5,
                            child: Container(
                              width: 8,
                              height: 8,
                              decoration: BoxDecoration(
                                color: palette.warning,
                                shape: BoxShape.circle,
                                border: Border.all(
                                  color: palette.paper,
                                  width: 1.5,
                                ),
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                ),
              ],
            ),
          ),
        );
      },
      child: Column(
        children: [
          Expanded(
            child: Stack(
              children: [
                if (!chat.initialLoaded && chat.requests.isEmpty)
                  const Center(child: CircularProgressIndicator())
                else if (chat.requests.isEmpty)
                  Center(
                    child: Padding(
                      padding: EdgeInsets.fromLTRB(24, safeTop + 64, 24, 24),
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Icon(
                            Icons.chat_bubble_outline,
                            size: 36,
                            color: palette.muted,
                          ),
                          const SizedBox(height: 12),
                          Text(
                            '开始一段新对话',
                            style: TextStyle(
                              color: palette.ink,
                              fontSize: 16,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                          const SizedBox(height: 6),
                          Text(
                            '支持发送文字、图片与文档，流式返回 Markdown 与数学公式。',
                            textAlign: TextAlign.center,
                            style: TextStyle(color: palette.muted, fontSize: 13.5),
                          ),
                        ],
                      ),
                    ),
                  )
                else
                  ListView.builder(
                    controller: _scrollController,
                    padding: EdgeInsets.fromLTRB(
                      14,
                      safeTop + 64 + (chat.errorBanner != null ? 56 : 0),
                      14,
                      16,
                    ),
                    itemCount: chat.requests.length + (chat.hasMore ? 1 : 0),
                    itemBuilder: (context, index) {
                      if (chat.hasMore && index == 0) {
                        return Padding(
                          padding: const EdgeInsets.only(bottom: 8),
                          child: Center(
                            child: TextButton.icon(
                              key: const Key('load_more_button'),
                              onPressed: chat.loadingMore
                                  ? null
                                  : chat.loadOlderMessages,
                              icon: chat.loadingMore
                                  ? const SizedBox(
                                      width: 14,
                                      height: 14,
                                      child: CircularProgressIndicator(
                                        strokeWidth: 2,
                                      ),
                                    )
                                  : const Icon(Icons.history, size: 16),
                              label: Text(
                                chat.loadingMore ? '正在加载…' : '加载更早消息',
                              ),
                            ),
                          ),
                        );
                      }
                      final reqIndex = chat.hasMore ? index - 1 : index;
                      final req = chat.requests[reqIndex];
                      final canPromote = req.isQueued && canPromoteBase;
                      return MessageTurnView(
                        key: ValueKey(req.requestId),
                        request: req,
                        liveDraft: chat.liveDraft,
                        liveActivity: chat.liveActivity,
                        canPromoteQueued: canPromote,
                        onPromoteQueued: () =>
                            chat.promoteQueuedToInsert(req.requestId),
                        onResend: () => _handleResend(req),
                        authHeaders: chat.authHeaders(),
                        attachmentUrlBuilder: chat.attachmentUrl,
                        isFileBusy: chat.isFileBusy,
                        onPreviewImage: (file) {
                          context.push(
                            '/image-preview',
                            extra: ImagePreviewArgs(
                              title: file.name,
                              imageUrl: chat.attachmentUrl(file.id),
                              headers: chat.authHeaders(),
                            ),
                          );
                        },
                        onOpenAttachment: chat.downloadAndOpenAttachment,
                        onDeleteAttachment: _confirmDeleteAttachment,
                        onOpenOutput: chat.downloadAndOpenOutput,
                        onShareOutput: chat.downloadAndShareOutput,
                        onDeleteOutput: _confirmDeleteOutput,
                      );
                    },
                  ),
                Positioned(
                  top: safeTop + 10,
                  left: 64,
                  right: showVoiceCallButton ? 64 : 14,
                  child: Align(
                    alignment: Alignment.centerLeft,
                    child: _FloatingGlassSurface(
                      borderRadius: BorderRadius.circular(10),
                      height: 40,
                      buttonKey: const Key('floating_thread_title'),
                      tooltip: title,
                      onTap: () {
                        ScaffoldMessenger.of(context)
                          ..hideCurrentSnackBar()
                          ..showSnackBar(
                            SnackBar(
                              content: Text(title),
                              duration: const Duration(seconds: 2),
                            ),
                          );
                      },
                      child: Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 14),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Flexible(
                              child: Text(
                                title,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  color: palette.ink,
                                  fontSize: 15,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            ),
                            if (isArchived) ...[
                              const SizedBox(width: 7),
                              Container(
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 6,
                                  vertical: 1,
                                ),
                                decoration: BoxDecoration(
                                  color: palette.tint,
                                  borderRadius: BorderRadius.circular(999),
                                ),
                                child: Text(
                                  '已归档',
                                  style: TextStyle(
                                    color: palette.focus,
                                    fontSize: 11,
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                              ),
                            ],
                            if (chat.connectionState ==
                                SseConnectionState.reconnecting) ...[
                              const SizedBox(width: 7),
                              Text(
                                '重连中',
                                style: TextStyle(
                                  color: palette.warning,
                                  fontSize: 11.5,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            ],
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
                if (showVoiceCallButton)
                  Positioned(
                    top: safeTop + 10,
                    right: 14,
                    child: _FloatingGlassSurface(
                      borderRadius: BorderRadius.circular(20),
                      width: 40,
                      height: 40,
                      tooltip: '语音通话',
                      buttonKey: const Key('start_voice_call_button'),
                      onTap: _handleOpenVoiceCall,
                      child: Icon(
                        Icons.call_rounded,
                        size: 20,
                        color: palette.ink,
                      ),
                    ),
                  ),
                if (chat.errorBanner != null)
                  Positioned(
                    top: safeTop + 58,
                    left: 12,
                    right: 12,
                    child: AppBanner(
                      message: chat.errorBanner!,
                      isError: true,
                      trailing: IconButton(
                        tooltip: '关闭提示',
                        onPressed: chat.clearError,
                        icon: Icon(Icons.close, size: 18, color: palette.warning),
                      ),
                    ),
                  ),
                if (!_stickToBottom && chat.requests.isNotEmpty)
                  Positioned(
                    right: 14,
                    bottom: 14,
                    child: FloatingActionButton.small(
                      tooltip: '回到底部',
                      backgroundColor: palette.paper,
                      foregroundColor: palette.focus,
                      onPressed: () {
                        setState(() {
                          _stickToBottom = true;
                        });
                        _scheduleScrollToBottom();
                      },
                      child: const Icon(Icons.arrow_downward_rounded),
                    ),
                  ),
              ],
            ),
          ),
          ChatComposer(
            controller: _inputController,
            archived: isArchived,
            sending: chat.sending,
            isRunning: activeRunningId != null,
            isStopping:
                activeRunningId != null && chat.stoppingId == activeRunningId,
            modelsState: directory.models,
            selection: chat.modelSelection,
            stagedAttachments: chat.stagedAttachments,
            hasShareBanner: chat.hasShareBanner,
            activeThreads: directory.activeThreads,
            currentThreadId: widget.threadId,
            onChanged: chat.saveDraftDebounced,
            onSend: _handleSend,
            onStop: chat.stopActiveReply,
            onRestoreThread: _handleRestoreThread,
            onSelectModel: (modelKey, thinkingLevel) =>
                chat.updateModelSelection(
                  modelKey: modelKey,
                  thinkingLevel: thinkingLevel,
                ),
            onPickGallery: _handlePickGallery,
            onTakePhoto: _handleTakePhoto,
            onPickDocuments: _handlePickDocuments,
            onRemoveStaged: chat.removeStagedAttachment,
            onRetryStaged: chat.retryStagedAttachment,
            onPreviewStagedImage: (item) {
              context.push(
                '/image-preview',
                extra: ImagePreviewArgs(
                  title: item.name,
                  localPath: item.localPath,
                ),
              );
            },
            onSwitchShareTarget: (nextThreadId) {
              _pendingPreserveShareOnSwitch = true;
              _pendingShareDraftText = _inputController.text;
              context.go('/chat/$nextThreadId');
            },
            onDismissShareBanner: chat.dismissShareBanner,
          ),
        ],
      ),
    );
  }
}

class _FloatingGlassSurface extends StatelessWidget {
  const _FloatingGlassSurface({
    required this.borderRadius,
    required this.height,
    required this.child,
    required this.onTap,
    this.width,
    this.tooltip,
    this.buttonKey,
  });

  final BorderRadius borderRadius;
  final double? width;
  final double height;
  final Widget child;
  final VoidCallback onTap;
  final String? tooltip;
  final Key? buttonKey;

  @override
  Widget build(BuildContext context) {
    final palette = AppTheme.paletteOf(context);
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final box = Container(
      width: width,
      height: height,
      decoration: BoxDecoration(
        borderRadius: borderRadius,
        boxShadow: isDark
            ? const [
                BoxShadow(
                  color: Color(0x52000000),
                  blurRadius: 16,
                  offset: Offset(0, 6),
                ),
                BoxShadow(
                  color: Color(0x38000000),
                  blurRadius: 28,
                  spreadRadius: 2,
                  offset: Offset(0, 9),
                ),
              ]
            : const [
                BoxShadow(
                  color: Color(0x14000000),
                  blurRadius: 16,
                  offset: Offset(0, 6),
                ),
                BoxShadow(
                  color: Color(0x0D000000),
                  blurRadius: 28,
                  spreadRadius: 2,
                  offset: Offset(0, 9),
                ),
              ],
      ),
      child: ClipRRect(
        borderRadius: borderRadius,
        child: BackdropFilter(
          filter: ImageFilter.blur(sigmaX: 12, sigmaY: 12),
          child: Material(
            color: palette.paper.withValues(alpha: 0.90),
            child: InkWell(
              key: buttonKey,
              borderRadius: borderRadius,
              onTap: onTap,
              child: Container(
                width: width,
                height: height,
                decoration: BoxDecoration(
                  borderRadius: borderRadius,
                  border: Border.all(
                    color: palette.line.withValues(alpha: 0.88),
                  ),
                ),
                alignment: width != null ? Alignment.center : null,
                child: width != null
                    ? child
                    : Center(widthFactor: 1, child: child),
              ),
            ),
          ),
        ),
      ),
    );
    if (tooltip == null) return box;
    return Tooltip(message: tooltip!, child: box);
  }
}

class _SidebarToggleIcon extends StatelessWidget {
  const _SidebarToggleIcon({required this.color});

  final Color color;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: 18,
      height: 18,
      child: CustomPaint(painter: _SidebarTogglePainter(color)),
    );
  }
}

class _SidebarTogglePainter extends CustomPainter {
  const _SidebarTogglePainter(this.color);

  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final sx = size.width / 24.0;
    final sy = size.height / 24.0;
    final paint = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.75 * sx
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;

    final rect = RRect.fromRectAndRadius(
      Rect.fromLTWH(3 * sx, 4 * sy, 18 * sx, 16 * sy),
      Radius.circular(2 * sx),
    );
    canvas.drawRRect(rect, paint);
    canvas.drawLine(Offset(9 * sx, 4 * sy), Offset(9 * sx, 20 * sy), paint);
  }

  @override
  bool shouldRepaint(covariant _SidebarTogglePainter oldDelegate) =>
      oldDelegate.color != color;
}
