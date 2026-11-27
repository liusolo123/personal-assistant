import 'package:go_router/go_router.dart';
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
  });

  final String currentThreadId;
  final void Function(String threadId) onSelectThread;

  @override
  State<ThreadDrawer> createState() => _ThreadDrawerState();
}

class _ThreadDrawerState extends State<ThreadDrawer> {
  bool _showArchived = false;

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
      Navigator.of(context).pop();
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
    } on ApiException catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(e.message)));
    }
  }

  Future<void> _restoreThread(ThreadRow thread) async {
    try {
      await context.read<DirectoryState>().restoreThread(thread.id);
      if (!mounted) return;
      Navigator.of(context).pop();
      widget.onSelectThread(thread.id);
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
      Navigator.of(context).pop();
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
    final archivedThreads = directory.archivedThreads;
    final notifications = directory.notifications;

    return Drawer(
      backgroundColor: p.sidebar,
      child: SafeArea(
        child: Column(
          children: [
            Container(
              padding: const EdgeInsets.fromLTRB(16, 14, 10, 12),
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
                  IconButton(
                    key: const Key('drawer_settings_button'),
                    tooltip: '设置',
                    onPressed: () {
                      Navigator.of(context).pop();
                      context.push('/settings');
                    },
                    icon: Icon(Icons.settings_outlined, color: p.muted),
                  ),
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 12, 12, 6),
              child: SizedBox(
                width: double.infinity,
                child: OutlinedButton.icon(
                  key: const Key('new_thread_button'),
                  onPressed: _showCreateThreadDialog,
                  icon: const Icon(Icons.add, size: 18),
                  label: const Text('新建旁聊'),
                ),
              ),
            ),
            Expanded(
              child: ListView(
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                children: [
                  for (final thread in activeThreads)
                    _ThreadTile(
                      thread: thread,
                      selected: thread.id == widget.currentThreadId,
                      unreadCount: notifications.unreadFor(thread.id),
                      onTap: () {
                        Navigator.of(context).pop();
                        widget.onSelectThread(thread.id);
                      },
                      onRename: thread.isMain
                          ? null
                          : () => _showRenameDialog(thread),
                      onArchive: thread.isMain
                          ? null
                          : () => _archiveThread(thread),
                    ),
                  if (proposedThreads.isNotEmpty) ...[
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
                  if (archivedThreads.isNotEmpty) ...[
                    const SizedBox(height: 8),
                    InkWell(
                      borderRadius: BorderRadius.circular(8),
                      onTap: () {
                        setState(() {
                          _showArchived = !_showArchived;
                        });
                      },
                      child: Padding(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 10,
                          vertical: 8,
                        ),
                        child: Row(
                          children: [
                            Text(
                              '已归档（${archivedThreads.length}）',
                              style: TextStyle(
                                color: p.muted,
                                fontSize: 12.5,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                            const Spacer(),
                            Icon(
                              _showArchived
                                  ? Icons.expand_less
                                  : Icons.expand_more,
                              size: 18,
                              color: p.muted,
                            ),
                          ],
                        ),
                      ),
                    ),
                    if (_showArchived)
                      for (final thread in archivedThreads)
                        ListTile(
                          dense: true,
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(10),
                          ),
                          selected: thread.id == widget.currentThreadId,
                          selectedTileColor: p.tint,
                          title: Text(
                            thread.title,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(color: p.muted, fontSize: 13.5),
                          ),
                          onTap: () {
                            Navigator.of(context).pop();
                            widget.onSelectThread(thread.id);
                          },
                          trailing: TextButton(
                            onPressed: () => _restoreThread(thread),
                            child: const Text('恢复'),
                          ),
                        ),
                  ],
                ],
              ),
            ),
          ],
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
