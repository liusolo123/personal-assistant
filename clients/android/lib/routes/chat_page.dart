import 'dart:async';

import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../common/api_client.dart';
import '../common/app_config.dart';
import '../common/app_theme.dart';
import '../common/sse_client.dart';
import '../models/chat_models.dart';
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

class _ChatPageState extends State<ChatPage> {
  final TextEditingController _inputController = TextEditingController();
  final ScrollController _scrollController = ScrollController();

  bool _stickToBottom = true;
  int _lastRequestCount = 0;
  String _lastDraftText = '';
  double _lastBottomInset = 0;

  @override
  void initState() {
    super.initState();
    _scrollController.addListener(_onScroll);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      _openThread(widget.threadId);
    });
  }

  @override
  void didUpdateWidget(covariant ChatPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.threadId != widget.threadId) {
      _stickToBottom = true;
      _lastRequestCount = 0;
      _lastDraftText = '';
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) return;
        _openThread(widget.threadId);
      });
    }
  }

  @override
  void dispose() {
    _scrollController.removeListener(_onScroll);
    _scrollController.dispose();
    _inputController.dispose();
    super.dispose();
  }

  Future<void> _openThread(String threadId) async {
    final chat = context.read<ChatState>();
    final directory = context.read<DirectoryState>();
    final draft = await chat.openThread(threadId);
    if (!mounted || widget.threadId != threadId) return;
    _inputController.value = TextEditingValue(
      text: draft,
      selection: TextSelection.collapsed(offset: draft.length),
    );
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

  Future<void> _handleSend() async {
    final text = _inputController.text;
    if (text.trim().isEmpty) return;
    final chat = context.read<ChatState>();
    _stickToBottom = true;
    final sent = await chat.sendMessage(text);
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

  Future<void> _handleRestoreThread() async {
    try {
      await context.read<DirectoryState>().restoreThread(widget.threadId);
    } on ApiException catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(e.message)));
    }
  }

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    final directory = context.watch<DirectoryState>();
    final chat = context.watch<ChatState>();

    final currentThread = directory.threadById(widget.threadId);
    final title = currentThread?.title ??
        (widget.threadId == AppConfig.mainThreadId ? '主会话' : '旁聊');
    final isArchived = currentThread?.isArchived ?? false;

    final unreadCount = directory.notifications.unreadFor(widget.threadId);
    if (unreadCount > 0) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) {
          unawaited(context.read<DirectoryState>().markThreadRead(widget.threadId));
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

    return Scaffold(
      resizeToAvoidBottomInset: true,
      drawer: ThreadDrawer(
        currentThreadId: widget.threadId,
        onSelectThread: (nextId) {
          if (nextId != widget.threadId) {
            context.go('/chat/$nextId');
          }
        },
      ),
      appBar: AppBar(
        leading: Builder(
          builder: (context) {
            return IconButton(
              key: const Key('open_drawer_button'),
              tooltip: '会话列表',
              onPressed: () => Scaffold.of(context).openDrawer(),
              icon: Badge(
                isLabelVisible: totalUnreadOther > 0,
                backgroundColor: p.warning,
                child: const Icon(Icons.menu),
              ),
            );
          },
        ),
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              title,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
            if (chat.connectionState == SseConnectionState.reconnecting)
              Text(
                '网络重连中（当前显示本地缓存）',
                style: TextStyle(
                  color: p.muted,
                  fontSize: 11,
                  fontWeight: FontWeight.w400,
                ),
              ),
          ],
        ),
        actions: [
          IconButton(
            key: const Key('open_settings_button'),
            tooltip: '设置',
            onPressed: () => context.push('/settings'),
            icon: const Icon(Icons.settings_outlined),
          ),
        ],
      ),
      body: Column(
        children: [
          if (chat.errorBanner != null)
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 10, 12, 0),
              child: AppBanner(
                message: chat.errorBanner!,
                isError: true,
                trailing: IconButton(
                  tooltip: '关闭提示',
                  onPressed: chat.clearError,
                  icon: Icon(Icons.close, size: 18, color: p.warning),
                ),
              ),
            ),
          Expanded(
            child: Stack(
              children: [
                if (!chat.initialLoaded && chat.requests.isEmpty)
                  const Center(child: CircularProgressIndicator())
                else if (chat.requests.isEmpty)
                  Center(
                    child: Padding(
                      padding: const EdgeInsets.all(24),
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Icon(
                            Icons.chat_bubble_outline,
                            size: 36,
                            color: p.muted,
                          ),
                          const SizedBox(height: 12),
                          Text(
                            '开始一段新对话',
                            style: TextStyle(
                              color: p.ink,
                              fontSize: 16,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                          const SizedBox(height: 6),
                          Text(
                            '发送消息后将流式返回回复，支持 Markdown 与数学公式。',
                            textAlign: TextAlign.center,
                            style: TextStyle(color: p.muted, fontSize: 13.5),
                          ),
                        ],
                      ),
                    ),
                  )
                else
                  ListView.builder(
                    controller: _scrollController,
                    padding: const EdgeInsets.fromLTRB(14, 10, 14, 16),
                    itemCount:
                        chat.requests.length + (chat.hasMore ? 1 : 0),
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
                      );
                    },
                  ),
                if (!_stickToBottom && chat.requests.isNotEmpty)
                  Positioned(
                    right: 14,
                    bottom: 14,
                    child: FloatingActionButton.small(
                      tooltip: '回到底部',
                      backgroundColor: p.paper,
                      foregroundColor: p.focus,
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
            onChanged: chat.saveDraftDebounced,
            onSend: _handleSend,
            onStop: chat.stopActiveReply,
            onRestoreThread: _handleRestoreThread,
            onSelectModel: (modelKey, thinkingLevel) =>
                chat.updateModelSelection(
                  modelKey: modelKey,
                  thinkingLevel: thinkingLevel,
                ),
          ),
        ],
      ),
    );
  }
}
