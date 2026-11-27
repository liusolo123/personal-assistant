import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../common/api_client.dart';
import '../common/app_theme.dart';
import '../common/sse_client.dart';
import '../models/thread_models.dart';
import '../states/auth_state.dart';
import '../states/directory_state.dart';
import 'clio_mark.dart';

class ThreadDrawer extends StatefulWidget {
  const ThreadDrawer({
    super.key,
    required this.currentThreadId,
    required this.onSelectThread,
    required this.onOpenSettings,
    required this.onClose,
  });

  final String currentThreadId;
  final void Function(String threadId) onSelectThread;
  final VoidCallback onOpenSettings;
  final VoidCallback onClose;

  @override
  State<ThreadDrawer> createState() => _ThreadDrawerState();
}

class _ThreadDrawerState extends State<ThreadDrawer> {
  final TextEditingController _searchController = TextEditingController();
  String _searchQuery = '';

  @override
  void dispose() {
    _searchController.dispose();
    super.dispose();
  }

  Future<void> _showCreateThreadDialog() async {
    final controller = TextEditingController();
    final title = await showDialog<String>(
      context: context,
      builder: (context) {
        return AlertDialog(
          title: const Text('新建旁聊'),
          content: TextField(
            controller: controller,
            autofocus: true,
            maxLength: 60,
            decoration: const InputDecoration(
              hintText: '输入旁聊标题（1-60 字）',
            ),
            onSubmitted: (value) => Navigator.of(context).pop(value.trim()),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(context).pop(),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () =>
                  Navigator.of(context).pop(controller.text.trim()),
              child: const Text('创建'),
            ),
          ],
        );
      },
    );
    controller.dispose();
    if (title == null || title.isEmpty || !mounted) return;
    try {
      final newId = await context.read<DirectoryState>().createThread(title);
      if (!mounted) return;
      if (_searchQuery.isNotEmpty) {
        _searchController.clear();
        setState(() {
          _searchQuery = '';
        });
      }
      widget.onClose();
      widget.onSelectThread(newId);
    } on ApiException catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(e.message)));
    }
  }

  Future<void> _showRenameDialog(ThreadRow thread) async {
    final controller = TextEditingController(text: thread.title);
    final title = await showDialog<String>(
      context: context,
      builder: (context) {
        return AlertDialog(
          title: const Text('重命名旁聊'),
          content: TextField(
            controller: controller,
            autofocus: true,
            maxLength: 60,
            decoration: const InputDecoration(hintText: '输入新的旁聊标题'),
            onSubmitted: (value) => Navigator.of(context).pop(value.trim()),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(context).pop(),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () =>
                  Navigator.of(context).pop(controller.text.trim()),
              child: const Text('保存'),
            ),
          ],
        );
      },
    );
    controller.dispose();
    if (title == null || title.isEmpty || title == thread.title || !mounted) {
      return;
    }
    try {
      await context.read<DirectoryState>().renameThread(thread.id, title);
    } on ApiException catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(e.message)));
    }
  }

  Future<void> _archiveThread(ThreadRow thread) async {
    try {
      await context.read<DirectoryState>().archiveThread(thread.id);
      if (!mounted) return;
      if (widget.currentThreadId == thread.id) {
        widget.onSelectThread('main');
      }
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('已归档，可在「设置 → 已归档会话」查看')),
      );
    } on ApiException catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(e.message)));
    }
  }

  Future<void> _confirmThread(ThreadRow thread) async {
    try {
      await context.read<DirectoryState>().confirmThread(thread.id);
      if (!mounted) return;
      widget.onClose();
      widget.onSelectThread(thread.id);
    } on ApiException catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(e.message)));
    }
  }

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    final auth = context.watch<AuthState>();
    final directory = context.watch<DirectoryState>();
    final activeThreads = directory.activeThreads;
    final proposedThreads = directory.proposedThreads;
    final notifications = directory.notifications;

    final query = _searchQuery.trim().toLowerCase();
    final mainThreads = activeThreads.where((t) => t.isMain).toList();
    final sideThreads = activeThreads.where((t) => !t.isMain).toList();
    final filteredSideThreads = query.isEmpty
        ? sideThreads
        : sideThreads
            .where((t) => t.title.toLowerCase().contains(query))
            .toList();

    return Material(
      color: p.sidebar,
      child: DecoratedBox(
        decoration: BoxDecoration(
          border: Border(right: BorderSide(color: p.line)),
        ),
        child: SafeArea(
          child: Column(
            children: [
              Container(
                padding: const EdgeInsets.fromLTRB(16, 14, 14, 12),
                decoration: BoxDecoration(
                  color: p.paper,
                  border: Border(bottom: BorderSide(color: p.line)),
                ),
                child: Row(
                  children: [
                    Container(
                      width: 34,
                      height: 34,
                      decoration: BoxDecoration(
                        color: p.ink,
                        borderRadius: BorderRadius.circular(10),
                      ),
                      alignment: Alignment.center,
                      child: ClioMark(
                        size: 24,
                        color: p.paper,
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            auth.session?.username ?? 'Clio',
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              color: p.ink,
                              fontSize: 15.5,
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                          Row(
                            children: [
                              Container(
                                width: 7,
                                height: 7,
                                decoration: BoxDecoration(
                                  shape: BoxShape.circle,
                                  color: directory.connectionState ==
                                          SseConnectionState.connected
                                      ? const Color(0xFF2E9E5B)
                                      : p.muted,
                                ),
                              ),
                              const SizedBox(width: 5),
                              Text(
                                directory.connectionState ==
                                        SseConnectionState.connected
                                    ? '实时已连接'
                                    : directory.connectionState ==
                                            SseConnectionState.reconnecting
                                        ? '正在重连…'
                                        : '离线缓存',
                                style: TextStyle(color: p.muted, fontSize: 12),
                              ),
                            ],
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
              Expanded(
                child: ListView(
                  padding:
                      const EdgeInsets.symmetric(horizontal: 8, vertical: 8),
                  children: [
                    if (query.isEmpty)
                      for (final thread in mainThreads)
                        _ThreadTile(
                          thread: thread,
                          selected: thread.id == widget.currentThreadId,
                          unreadCount: notifications.unreadFor(thread.id),
                          onTap: () {
                            widget.onClose();
                            widget.onSelectThread(thread.id);
                          },
                        ),
                    if (sideThreads.isNotEmpty)
                      Padding(
                        padding: const EdgeInsets.fromLTRB(10, 10, 10, 4),
                        child: Row(
                          children: [
                            Text(
                              query.isEmpty ? '旁聊' : '搜索旁聊结果',
                              style: TextStyle(
                                color: p.muted,
                                fontSize: 12,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                            const Spacer(),
                            Text(
                              query.isEmpty
                                  ? '${sideThreads.length}'
                                  : '${filteredSideThreads.length} / ${sideThreads.length}',
                              style: TextStyle(
                                color: p.muted,
                                fontSize: 11.5,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                          ],
                        ),
                      ),
                    if (filteredSideThreads.isEmpty && query.isNotEmpty)
                      Padding(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 14,
                          vertical: 28,
                        ),
                        child: Text(
                          '未找到包含「${_searchQuery.trim()}」的旁聊',
                          textAlign: TextAlign.center,
                          style: TextStyle(color: p.muted, fontSize: 13),
                        ),
                      )
                    else
                      for (final thread in filteredSideThreads)
                        _ThreadTile(
                          thread: thread,
                          selected: thread.id == widget.currentThreadId,
                          unreadCount: notifications.unreadFor(thread.id),
                          onTap: () {
                            widget.onClose();
                            widget.onSelectThread(thread.id);
                          },
                          onRename: () => _showRenameDialog(thread),
                          onArchive: () => _archiveThread(thread),
                        ),
                    if (query.isEmpty && proposedThreads.isNotEmpty) ...[
                      Padding(
                        padding: const EdgeInsets.fromLTRB(10, 14, 10, 6),
                        child: Text(
                          '建议新建的旁聊',
                          style: TextStyle(
                            color: p.muted,
                            fontSize: 12,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ),
                      for (final thread in proposedThreads)
                        ListTile(
                          dense: true,
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(10),
                          ),
                          title: Text(
                            thread.title,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(color: p.ink, fontSize: 14),
                          ),
                          trailing: TextButton(
                            onPressed: () => _confirmThread(thread),
                            child: const Text('开启'),
                          ),
                        ),
                    ],
                  ],
                ),
              ),
              Container(
                padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
                decoration: BoxDecoration(
                  color: p.paper,
                  border: Border(top: BorderSide(color: p.line)),
                ),
                child: Row(
                  children: [
                    _FooterIconButton(
                      key: const Key('drawer_settings_button'),
                      tooltip: '设置',
                      icon: Icons.settings_outlined,
                      onPressed: () {
                        widget.onClose();
                        widget.onOpenSettings();
                      },
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Container(
                        height: 46,
                        decoration: BoxDecoration(
                          color: p.surface,
                          borderRadius: BorderRadius.circular(14),
                          border: Border.all(color: p.line),
                        ),
                        padding: const EdgeInsets.only(left: 10, right: 4),
                        child: Row(
                          children: [
                            Icon(Icons.search, size: 18, color: p.muted),
                            const SizedBox(width: 6),
                            Expanded(
                              child: TextField(
                                key: const Key('thread_search_input'),
                                controller: _searchController,
                                onChanged: (value) {
                                  setState(() {
                                    _searchQuery = value;
                                  });
                                },
                                style: TextStyle(
                                  color: p.ink,
                                  fontSize: 14.5,
                                ),
                                decoration: InputDecoration(
                                  isDense: true,
                                  filled: false,
                                  hintText: '搜索',
                                  hintStyle: TextStyle(
                                    color: p.muted,
                                    fontSize: 14.5,
                                  ),
                                  border: InputBorder.none,
                                  enabledBorder: InputBorder.none,
                                  focusedBorder: InputBorder.none,
                                  contentPadding:
                                      const EdgeInsets.symmetric(vertical: 10),
                                ),
                              ),
                            ),
                            if (_searchQuery.isNotEmpty)
                              SizedBox(
                                width: 28,
                                height: 28,
                                child: IconButton(
                                  key: const Key('clear_thread_search_button'),
                                  padding: EdgeInsets.zero,
                                  tooltip: '清除搜索',
                                  onPressed: () {
                                    _searchController.clear();
                                    setState(() {
                                      _searchQuery = '';
                                    });
                                  },
                                  icon: Icon(
                                    Icons.close,
                                    size: 16,
                                    color: p.muted,
                                  ),
                                ),
                              ),
                          ],
                        ),
                      ),
                    ),
                    const SizedBox(width: 10),
                    _FooterIconButton(
                      key: const Key('new_thread_button'),
                      tooltip: '新建旁聊',
                      icon: Icons.add,
                      highlighted: true,
                      onPressed: _showCreateThreadDialog,
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _FooterIconButton extends StatelessWidget {
  const _FooterIconButton({
    super.key,
    required this.tooltip,
    required this.icon,
    required this.onPressed,
    this.highlighted = false,
  });

  final String tooltip;
  final IconData icon;
  final VoidCallback onPressed;
  final bool highlighted;

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    return Tooltip(
      message: tooltip,
      child: Material(
        color: highlighted ? p.tint : p.surface,
        borderRadius: BorderRadius.circular(14),
        child: InkWell(
          borderRadius: BorderRadius.circular(14),
          onTap: onPressed,
          child: Container(
            width: 56,
            height: 46,
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(14),
              border: Border.all(
                color: highlighted
                    ? Color.lerp(p.line, p.accent, 0.45)!
                    : p.line,
              ),
            ),
            alignment: Alignment.center,
            child: Icon(
              icon,
              size: 22,
              color: highlighted ? p.focus : p.ink,
            ),
          ),
        ),
      ),
    );
  }
}

class _ThreadTile extends StatelessWidget {
  const _ThreadTile({
    required this.thread,
    required this.selected,
    required this.unreadCount,
    required this.onTap,
    this.onRename,
    this.onArchive,
  });

  final ThreadRow thread;
  final bool selected;
  final int unreadCount;
  final VoidCallback onTap;
  final VoidCallback? onRename;
  final VoidCallback? onArchive;

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    return Container(
      margin: const EdgeInsets.symmetric(vertical: 2),
      decoration: BoxDecoration(
        color: selected ? p.tint : Colors.transparent,
        borderRadius: BorderRadius.circular(10),
      ),
      child: InkWell(
        borderRadius: BorderRadius.circular(10),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(12, 10, 4, 10),
          child: Row(
            children: [
              Icon(
                thread.isMain
                    ? Icons.chat_bubble_outline
                    : Icons.forum_outlined,
                size: 18,
                color: selected ? p.focus : p.muted,
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      thread.title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        color: selected ? p.focus : p.ink,
                        fontSize: 14.5,
                        fontWeight:
                            selected ? FontWeight.w600 : FontWeight.w500,
                      ),
                    ),
                    if (thread.busy)
                      Padding(
                        padding: const EdgeInsets.only(top: 2),
                        child: Text(
                          '回复中',
                          style: TextStyle(
                            color: p.action,
                            fontSize: 11.5,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ),
                  ],
                ),
              ),
              if (unreadCount > 0)
                Container(
                  margin: const EdgeInsets.only(right: 4),
                  padding: const EdgeInsets.symmetric(
                    horizontal: 6,
                    vertical: 2,
                  ),
                  decoration: BoxDecoration(
                    color: p.warning,
                    borderRadius: BorderRadius.circular(999),
                  ),
                  child: Text(
                    unreadCount > 99 ? '99+' : '$unreadCount',
                    style: const TextStyle(
                      color: Colors.white,
                      fontSize: 11,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
              if (onRename != null || onArchive != null)
                PopupMenuButton<String>(
                  icon: Icon(Icons.more_vert, size: 18, color: p.muted),
                  padding: EdgeInsets.zero,
                  onSelected: (value) {
                    if (value == 'rename') onRename?.call();
                    if (value == 'archive') onArchive?.call();
                  },
                  itemBuilder: (context) => [
                    if (onRename != null)
                      const PopupMenuItem(value: 'rename', child: Text('改名')),
                    if (onArchive != null)
                      const PopupMenuItem(value: 'archive', child: Text('归档')),
                  ],
                )
              else
                const SizedBox(width: 8),
            ],
          ),
        ),
      ),
    );
  }
}
