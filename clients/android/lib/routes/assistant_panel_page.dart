import 'dart:async';

import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../common/api_client.dart';
import '../common/app_config.dart';
import '../common/app_theme.dart';
import '../common/formatters.dart';
import '../common/sse_client.dart';
import '../models/memory_models.dart';
import '../models/persona_models.dart';
import '../models/task_models.dart';
import '../models/thread_models.dart';
import '../states/auth_state.dart';
import '../states/chat_state.dart';
import '../states/directory_state.dart';
import '../widgets/app_banner.dart';

/// Full-screen right-side assistant panel: model, tasks, persona and memory.
class AssistantPanelPage extends StatefulWidget {
  const AssistantPanelPage({super.key, required this.threadId});

  final String threadId;

  @override
  State<AssistantPanelPage> createState() => _AssistantPanelPageState();
}

class _AssistantPanelPageState extends State<AssistantPanelPage> {
  static const int _collapsedTaskCount = 5;

  late int _tabIndex;
  bool _applyingModel = false;

  ScheduledTasksSnapshot? _tasks;
  bool _tasksLoading = false;
  String? _tasksError;
  DateTime? _tasksFetchedAt;
  bool _tasksExpanded = false;
  final Set<String> _expandedTaskIds = <String>{};
  final Map<String, List<TaskRunSummary>> _taskRuns = {};
  final Set<String> _taskRunsLoading = <String>{};
  final Map<String, String> _taskRunErrors = {};

  MemorySnapshot? _memory;
  bool _memoryLoading = false;
  String? _memoryError;

  @override
  void initState() {
    super.initState();
    _tabIndex = context.read<DirectoryState>().panelTabIndex;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      _loadTab(_tabIndex);
    });
  }

  void _closePanel() {
    if (context.canPop()) {
      context.pop();
    } else {
      context.go('/chat/${widget.threadId}');
    }
  }

  void _selectTab(int index) {
    if (_tabIndex == index) return;
    setState(() {
      _tabIndex = index;
    });
    context.read<DirectoryState>().setPanelTabIndex(index);
    _loadTab(index);
  }

  void _loadTab(int index) {
    if (index == 1) {
      unawaited(_loadTasks());
      return;
    }
    if (index == 2) {
      unawaited(_loadMemory());
      unawaited(context.read<DirectoryState>().refreshPersona());
    }
  }

  Future<void> _loadTasks() async {
    if (_tasksLoading) return;
    final api = context.read<AuthState>().api;
    final hadData = _tasks != null;
    setState(() {
      _tasksLoading = true;
      if (!hadData) _tasksError = null;
    });
    try {
      final snapshot = await api.listTasks();
      if (!mounted) return;
      setState(() {
        _tasks = snapshot;
        _tasksError = null;
        _tasksFetchedAt = DateTime.now();
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _tasksError = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _tasksError = '任务列表暂时不可用，请稍后重试。';
      });
    } finally {
      if (mounted) {
        setState(() {
          _tasksLoading = false;
        });
      }
    }
  }

  Future<void> _loadMemory() async {
    if (_memoryLoading) return;
    final api = context.read<AuthState>().api;
    final hadData = _memory != null;
    setState(() {
      _memoryLoading = true;
      if (!hadData) _memoryError = null;
    });
    try {
      final snapshot = await api.getMemory();
      if (!mounted) return;
      setState(() {
        _memory = snapshot;
        _memoryError = null;
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _memoryError = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _memoryError = '长期记忆暂时不可用，请稍后重试。';
      });
    } finally {
      if (mounted) {
        setState(() {
          _memoryLoading = false;
        });
      }
    }
  }

  Future<void> _loadTaskRuns(String jobId) async {
    if (_taskRuns.containsKey(jobId) || _taskRunsLoading.contains(jobId)) {
      return;
    }
    final api = context.read<AuthState>().api;
    setState(() {
      _taskRunsLoading.add(jobId);
      _taskRunErrors.remove(jobId);
    });
    try {
      final runs = await api.listTaskRuns(jobId);
      if (!mounted) return;
      setState(() {
        _taskRuns[jobId] = runs;
        _taskRunsLoading.remove(jobId);
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _taskRunErrors[jobId] = e.message;
        _taskRunsLoading.remove(jobId);
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _taskRunErrors[jobId] = '无法读取运行记录。';
        _taskRunsLoading.remove(jobId);
      });
    }
  }

  Future<void> _selectModel(PublicModelOption model) async {
    if (_applyingModel) return;
    final chat = context.read<ChatState>();
    setState(() {
      _applyingModel = true;
    });
    await chat.updateModelSelection(
      modelKey: model.modelKey,
      thinkingLevel: model.supportedThinkingLevels.length > 1
          ? model.defaultThinkingLevel
          : null,
    );
    if (mounted) {
      setState(() {
        _applyingModel = false;
      });
    }
  }

  Future<void> _selectThinkingLevel(
    PublicModelOption model,
    String level,
  ) async {
    if (_applyingModel) return;
    final chat = context.read<ChatState>();
    setState(() {
      _applyingModel = true;
    });
    await chat.updateModelSelection(
      modelKey: model.modelKey,
      thinkingLevel: level,
    );
    if (mounted) {
      setState(() {
        _applyingModel = false;
      });
    }
  }

  void _toggleTask(ScheduledTaskSummary task) {
    final expanded = _expandedTaskIds.contains(task.id);
    setState(() {
      if (expanded) {
        _expandedTaskIds.remove(task.id);
      } else {
        _expandedTaskIds.add(task.id);
      }
    });
    if (!expanded && task.lastStatus == 'failed') {
      unawaited(_loadTaskRuns(task.id));
    }
  }

  String _connectionLabel(SseConnectionState state) {
    switch (state) {
      case SseConnectionState.connected:
        return '已同步';
      case SseConnectionState.connecting:
        return '连接中';
      case SseConnectionState.reconnecting:
        return '重连中';
      case SseConnectionState.disconnected:
        return '离线';
    }
  }

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    final directory = context.watch<DirectoryState>();
    final chat = context.watch<ChatState>();
    final thread = directory.threadById(widget.threadId);
    final threadTitle =
        thread?.title ??
        (widget.threadId == AppConfig.mainThreadId ? '主会话' : '旁聊');
    final archived = thread?.isArchived ?? false;

    return Scaffold(
      backgroundColor: p.sidebar,
      body: SafeArea(
        child: LayoutBuilder(
          builder: (context, constraints) {
            final width = constraints.maxWidth > 720
                ? 720.0
                : constraints.maxWidth;
            return Center(
              child: SizedBox(
                width: width,
                height: constraints.maxHeight,
                child: Column(
                  children: [
                    _buildHeader(
                      p,
                      threadTitle: threadTitle,
                      connectionLabel: _connectionLabel(
                        directory.connectionState,
                      ),
                    ),
                    _buildTabBar(p),
                    Expanded(
                      child: IndexedStack(
                        index: _tabIndex,
                        children: [
                          _buildModelTab(p, directory, chat, archived),
                          _buildTasksTab(p),
                          _buildPersonaTab(p, directory),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            );
          },
        ),
      ),
    );
  }

  Widget _buildHeader(
    AppPalette p, {
    required String threadTitle,
    required String connectionLabel,
  }) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 10, 12, 0),
      child: SizedBox(
        height: 48,
        child: Row(
          children: [
            IconButton(
              key: const Key('assistant_panel_close_button'),
              tooltip: '关闭面板',
              onPressed: _closePanel,
              padding: EdgeInsets.zero,
              constraints: const BoxConstraints.tightFor(width: 44, height: 44),
              icon: Icon(Icons.close_rounded, size: 22, color: p.ink),
            ),
            const SizedBox(width: 2),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  Text(
                    '助理面板',
                    style: TextStyle(
                      color: p.ink,
                      fontSize: 16.5,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(height: 1),
                  Text(
                    '$threadTitle · 当前对话',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(color: p.muted, fontSize: 11.5),
                  ),
                ],
              ),
            ),
            const SizedBox(width: 8),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 3),
              decoration: BoxDecoration(
                color: p.surface,
                borderRadius: BorderRadius.circular(999),
                border: Border.all(color: p.line),
              ),
              child: Text(
                connectionLabel,
                style: TextStyle(
                  color: connectionLabel == '重连中' ? p.warning : p.muted,
                  fontSize: 11.5,
                  fontWeight: FontWeight.w500,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildTabBar(AppPalette p) {
    const labels = ['模型', '任务', '角色与记忆'];
    const keys = ['panel_tab_model', 'panel_tab_tasks', 'panel_tab_persona'];
    return Container(
      margin: const EdgeInsets.fromLTRB(12, 8, 12, 0),
      padding: const EdgeInsets.all(4),
      decoration: BoxDecoration(
        color: p.surface,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: p.line),
      ),
      child: Row(
        children: [
          for (var index = 0; index < labels.length; index++)
            Expanded(
              child: Padding(
                padding: EdgeInsets.only(
                  left: index == 0 ? 0 : 1,
                  right: index == labels.length - 1 ? 0 : 1,
                ),
                child: Semantics(
                  button: true,
                  selected: _tabIndex == index,
                  child: Material(
                    color: _tabIndex == index ? p.tint : Colors.transparent,
                    borderRadius: BorderRadius.circular(9),
                    child: InkWell(
                      key: Key(keys[index]),
                      borderRadius: BorderRadius.circular(9),
                      onTap: () => _selectTab(index),
                      child: SizedBox(
                        height: 36,
                        child: Center(
                          child: Text(
                            labels[index],
                            style: TextStyle(
                              color: _tabIndex == index ? p.focus : p.muted,
                              fontSize: 12.5,
                              fontWeight: _tabIndex == index
                                  ? FontWeight.w600
                                  : FontWeight.w500,
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }

  Widget _buildModelTab(
    AppPalette p,
    DirectoryState directory,
    ChatState chat,
    bool archived,
  ) {
    final modelsState = directory.models;
    final selection = chat.modelSelection;
    final currentModel =
        modelsState.findModel(selection?.effectiveModelKey) ??
        modelsState.findModel(modelsState.defaultModelKey) ??
        (modelsState.models.isNotEmpty ? modelsState.models.first : null);
    final levels =
        currentModel?.supportedThinkingLevels ?? const <String>['off'];
    final currentLevel =
        selection?.effectiveThinkingLevel ??
        currentModel?.defaultThinkingLevel ??
        'off';
    final locked = archived || _applyingModel;
    final statusLabel = _applyingModel
        ? '正在应用…'
        : (selection?.fallbackApplied == true ? '已回退' : '已生效');

    return ListView(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: const EdgeInsets.fromLTRB(12, 12, 12, 32),
      children: [
        if (archived) ...[
          Container(
            padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
            decoration: BoxDecoration(
              color: p.warningTint,
              borderRadius: BorderRadius.circular(10),
            ),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Icon(Icons.info_outline, size: 15, color: p.warning),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    '已归档线程不可切换模型。恢复线程后可继续调整。',
                    style: TextStyle(
                      color: p.warning,
                      fontSize: 12,
                      height: 1.5,
                    ),
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(height: 10),
        ],
        if (chat.errorBanner != null) ...[
          AppBanner(
            message: chat.errorBanner!,
            isError: true,
            trailing: IconButton(
              tooltip: '关闭提示',
              onPressed: chat.clearError,
              icon: Icon(Icons.close, size: 18, color: p.warning),
            ),
          ),
          const SizedBox(height: 10),
        ],
        if (modelsState.models.isEmpty)
          Card(
            child: Padding(
              padding: const EdgeInsets.all(18),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    '模型列表暂时不可用',
                    style: TextStyle(
                      color: p.ink,
                      fontSize: 14,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(height: 6),
                  Text(
                    '检查网络后重试，或稍后回到此页自动刷新。',
                    style: TextStyle(color: p.muted, fontSize: 12.5),
                  ),
                  const SizedBox(height: 12),
                  OutlinedButton(
                    onPressed: () => unawaited(directory.refreshAll()),
                    child: const Text('重新加载'),
                  ),
                ],
              ),
            ),
          )
        else
          Card(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(14, 14, 14, 8),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(
                    children: [
                      Text(
                        '当前会话',
                        style: TextStyle(
                          color: p.muted,
                          fontSize: 12,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                      const SizedBox(width: 8),
                      _PanelPill(label: '线程级', color: p.focus, tint: p.tint),
                      const Spacer(),
                      _PanelPill(
                        label: statusLabel,
                        color: selection?.fallbackApplied == true
                            ? p.warning
                            : p.muted,
                        tint: p.surface,
                      ),
                    ],
                  ),
                  const SizedBox(height: 6),
                  for (
                    var index = 0;
                    index < modelsState.models.length;
                    index++
                  ) ...[
                    if (index > 0) Divider(height: 1, color: p.line),
                    _buildModelRow(
                      p,
                      model: modelsState.models[index],
                      selected:
                          currentModel?.modelKey ==
                          modelsState.models[index].modelKey,
                      disabled: locked,
                    ),
                  ],
                ],
              ),
            ),
          ),
        if (currentModel != null && levels.length > 1) ...[
          const SizedBox(height: 10),
          Card(
            child: Padding(
              padding: const EdgeInsets.all(14),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    '思考强度',
                    style: TextStyle(
                      color: p.muted,
                      fontSize: 12,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(height: 9),
                  Opacity(
                    opacity: locked ? 0.45 : 1,
                    child: IgnorePointer(
                      ignoring: locked,
                      child: Wrap(
                        spacing: 6,
                        runSpacing: 6,
                        children: [
                          for (final level in levels)
                            ChoiceChip(
                              key: Key('panel_thinking_$level'),
                              label: Text(thinkingLevelLabel(level)),
                              selected: currentLevel == level,
                              onSelected: (_) => unawaited(
                                _selectThinkingLevel(currentModel, level),
                              ),
                            ),
                        ],
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ],
        const SizedBox(height: 10),
        Text(
          '点选即生效，仅影响当前会话；归档线程不可修改。',
          style: TextStyle(color: p.muted, fontSize: 11.5),
        ),
      ],
    );
  }

  Widget _buildModelRow(
    AppPalette p, {
    required PublicModelOption model,
    required bool selected,
    required bool disabled,
  }) {
    final meta = [
      if (model.reasoning) '支持思考',
      model.supportsImages ? '支持图片' : '仅文字',
      if (model.isDefault) '默认',
    ].join(' · ');
    return Opacity(
      opacity: disabled ? 0.45 : 1,
      child: IgnorePointer(
        ignoring: disabled,
        child: InkWell(
          key: Key('panel_model_${model.modelKey}'),
          borderRadius: BorderRadius.circular(10),
          onTap: () => unawaited(_selectModel(model)),
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 11),
            decoration: BoxDecoration(
              color: selected ? p.tint : null,
              borderRadius: BorderRadius.circular(10),
            ),
            child: Row(
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        model.displayName,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          color: selected ? p.focus : p.ink,
                          fontSize: 14,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        meta,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(color: p.muted, fontSize: 11.5),
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: 10),
                Container(
                  width: 21,
                  height: 21,
                  decoration: BoxDecoration(
                    color: selected ? p.action : Colors.transparent,
                    shape: BoxShape.circle,
                    border: Border.all(
                      color: selected ? p.action : p.line,
                      width: 1.5,
                    ),
                  ),
                  child: selected
                      ? Icon(Icons.check, size: 13, color: p.actionInk)
                      : null,
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildTasksTab(AppPalette p) {
    final snapshot = _tasks;
    final tasks = snapshot == null
        ? const <ScheduledTaskSummary>[]
        : _sortedTasks(snapshot.jobs);
    final shown = _tasksExpanded
        ? tasks
        : tasks.take(_collapsedTaskCount).toList(growable: false);
    final remaining = tasks.length - _collapsedTaskCount;

    return RefreshIndicator(
      onRefresh: _loadTasks,
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(12, 12, 12, 32),
        children: [
          if (_tasksError != null) ...[
            AppBanner(
              message: _tasksError!,
              isError: true,
              trailing: TextButton(
                onPressed: _tasksLoading ? null : _loadTasks,
                child: const Text('重试'),
              ),
            ),
            const SizedBox(height: 10),
          ],
          if (snapshot == null && _tasksLoading)
            const _PanelLoadingTile(label: '正在载入定时任务…'),
          if (snapshot != null) ...[
            Row(
              children: [
                Expanded(
                  child: Text(
                    [
                      '已启用 ${snapshot.activeCount} / ${snapshot.activeLimit}',
                      if (snapshot.timeZone.trim().isNotEmpty)
                        '时区 ${snapshot.timeZone.trim()}',
                    ].join(' · '),
                    style: TextStyle(color: p.muted, fontSize: 11.5),
                  ),
                ),
                if (_tasksFetchedAt != null)
                  Text(
                    '更新于 ${_formatClock(_tasksFetchedAt!)}',
                    style: TextStyle(color: p.muted, fontSize: 11.5),
                  ),
              ],
            ),
            const SizedBox(height: 8),
            if (tasks.isEmpty)
              Card(
                child: Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 20,
                    vertical: 38,
                  ),
                  child: Column(
                    children: [
                      Icon(
                        Icons.event_note_outlined,
                        size: 30,
                        color: p.muted.withValues(alpha: 0.5),
                      ),
                      const SizedBox(height: 8),
                      Text(
                        '暂无定时任务',
                        style: TextStyle(
                          color: p.ink,
                          fontSize: 13.5,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                      const SizedBox(height: 4),
                      Text(
                        '可以直接在对话里让我创建提醒或定时汇报。',
                        textAlign: TextAlign.center,
                        style: TextStyle(color: p.muted, fontSize: 12),
                      ),
                    ],
                  ),
                ),
              )
            else ...[
              for (final task in shown) ...[
                _buildTaskCard(p, task),
                const SizedBox(height: 10),
              ],
              if (tasks.length > _collapsedTaskCount)
                OutlinedButton.icon(
                  key: const Key('tasks_more_button'),
                  onPressed: () {
                    setState(() {
                      _tasksExpanded = !_tasksExpanded;
                    });
                  },
                  icon: Icon(
                    _tasksExpanded
                        ? Icons.expand_less_rounded
                        : Icons.expand_more_rounded,
                    size: 18,
                  ),
                  label: Text(_tasksExpanded ? '收起任务' : '更多任务（$remaining）'),
                ),
            ],
          ],
          const SizedBox(height: 10),
          Text(
            '任务为只读视图；可在网页端任务页创建、暂停或编辑。',
            style: TextStyle(color: p.muted, fontSize: 11.5),
          ),
        ],
      ),
    );
  }

  Widget _buildTaskCard(AppPalette p, ScheduledTaskSummary task) {
    final expanded = _expandedTaskIds.contains(task.id);
    final metaParts = <String>[
      task.isDirectReminder ? '直接提醒' : '助理执行',
      if (task.scheduleText?.trim().isNotEmpty == true)
        task.scheduleText!.trim(),
      if (task.running)
        '正在运行'
      else if (task.isActive && task.nextRunAt != null)
        '下次 ${_formatRelativeMoment(task.nextRunAt!)}'
      else if (task.isPaused)
        '已暂停'
      else if (task.isCompleted)
        '已完成',
    ];
    final dotColor = task.running
        ? p.action
        : task.isActive
        ? p.accent
        : task.isPaused
        ? p.muted
        : p.line;
    final badgeColor = task.running || task.isActive ? p.focus : p.muted;
    final badgeTint = task.running || task.isActive ? p.tint : p.surface;
    final badgeLabel = task.running
        ? '运行中'
        : task.isActive
        ? '已启用'
        : task.isPaused
        ? '已暂停'
        : '已完成';

    return Card(
      child: InkWell(
        key: Key('task_card_${task.id}'),
        borderRadius: BorderRadius.circular(14),
        onTap: () => _toggleTask(task),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(13, 12, 13, 12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Container(
                    width: 8,
                    height: 8,
                    decoration: BoxDecoration(
                      color: dotColor,
                      shape: BoxShape.circle,
                      boxShadow: task.running
                          ? [
                              BoxShadow(
                                color: p.action.withValues(alpha: 0.3),
                                blurRadius: 0,
                                spreadRadius: 3,
                              ),
                            ]
                          : null,
                    ),
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      task.title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        color: p.ink,
                        fontSize: 13.5,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  _PanelPill(
                    label: badgeLabel,
                    color: badgeColor,
                    tint: badgeTint,
                  ),
                ],
              ),
              const SizedBox(height: 4),
              Text(
                metaParts.join(' · '),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(color: p.muted, fontSize: 11.5),
              ),
              if (expanded) _buildTaskDetail(p, task),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildTaskDetail(AppPalette p, ScheduledTaskSummary task) {
    final runs = _taskRuns[task.id];
    final runError = _taskRunErrors[task.id];
    final loadingRuns = _taskRunsLoading.contains(task.id);
    final lastStatus = _lastRunStatusLabel(task.lastStatus);
    final lastRunAt = task.lastRunAt;
    final nextRun = task.isActive && task.nextRunAt != null
        ? '下次：${_formatRelativeMoment(task.nextRunAt!)}'
        : task.isPaused
        ? '下次：恢复任务后重新计算'
        : task.isCompleted
        ? '下次：一次性任务已结束'
        : '下次：未安排';

    return Container(
      margin: const EdgeInsets.only(top: 10),
      padding: const EdgeInsets.only(top: 9),
      decoration: BoxDecoration(
        border: Border(top: BorderSide(color: p.line)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(nextRun, style: TextStyle(color: p.muted, fontSize: 11.5)),
          const SizedBox(height: 4),
          Text(
            '上次：$lastStatus'
            '${lastRunAt != null ? ' · ${formatMessageTime(lastRunAt)}' : ''}',
            style: TextStyle(color: p.muted, fontSize: 11.5),
          ),
          if (task.lastStatus == 'failed') ...[
            const SizedBox(height: 4),
            Text(
              loadingRuns
                  ? '正在读取失败原因…'
                  : '失败原因：${_failureLine(runs) ?? runError ?? '未记录失败原因'}',
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                color: runError != null && runs == null ? p.muted : p.warning,
                fontSize: 11.5,
                height: 1.45,
              ),
            ),
          ],
          const SizedBox(height: 6),
          Text(
            '点按卡片可收起；任务为只读视图。',
            style: TextStyle(color: p.muted, fontSize: 10.5),
          ),
        ],
      ),
    );
  }

  Widget _buildPersonaTab(AppPalette p, DirectoryState directory) {
    final persona = directory.persona;
    return RefreshIndicator(
      onRefresh: () async {
        await Future.wait([_loadMemory(), directory.refreshPersona()]);
      },
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(12, 12, 12, 32),
        children: [
          if (_memoryError != null) ...[
            AppBanner(
              message: _memoryError!,
              isError: true,
              trailing: TextButton(
                onPressed: _memoryLoading ? null : _loadMemory,
                child: const Text('重试'),
              ),
            ),
            const SizedBox(height: 10),
          ],
          _buildPersonaCard(p, persona),
          const SizedBox(height: 10),
          _buildMemoryCard(p),
          const SizedBox(height: 10),
          Text(
            '记忆卡只显示原始文件封面；点开后可查看并直接编辑 MEMORY.md。',
            style: TextStyle(color: p.muted, fontSize: 11.5),
          ),
        ],
      ),
    );
  }

  Widget _buildPersonaCard(AppPalette p, PersonaSnapshot? persona) {
    final fields = persona?.fields;
    final customName = fields?.assistantName.trim() ?? '';
    final name = customName.isNotEmpty
        ? customName
        : (persona?.defaultAssistantName ?? 'Clio');
    final userAddress = fields?.userAddress.trim() ?? '';
    final presetLabels = fields == null
        ? const <String>[]
        : fields.stylePresets
              .map(persona!.presetLabel)
              .where((label) => label.trim().isNotEmpty)
              .toList(growable: false);
    final style = presetLabels.isNotEmpty
        ? presetLabels.join('、')
        : (fields?.styleNotes.trim().isNotEmpty == true ? '自定义风格' : '默认风格');
    final updatedAt = persona?.updatedAt;

    return Card(
      child: InkWell(
        key: const Key('panel_persona_card'),
        borderRadius: BorderRadius.circular(14),
        onTap: () async {
          await context.push('/persona');
          if (mounted) {
            unawaited(context.read<DirectoryState>().refreshPersona());
          }
        },
        child: Padding(
          padding: const EdgeInsets.all(14),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Container(
                width: 42,
                height: 42,
                decoration: BoxDecoration(
                  color: p.tint,
                  shape: BoxShape.circle,
                ),
                child: Icon(
                  Icons.auto_awesome_outlined,
                  size: 20,
                  color: p.focus,
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Text(
                          '角色设定',
                          style: TextStyle(
                            color: p.ink,
                            fontSize: 14,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                        const SizedBox(width: 7),
                        Flexible(
                          child: _PanelPill(
                            label: name,
                            color: p.focus,
                            tint: p.tint,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 4),
                    Text(
                      persona == null
                          ? '正在载入角色设定…'
                          : '${userAddress.isEmpty ? '尚未设置称呼' : '称呼「$userAddress」'}'
                                ' · 风格：$style',
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        color: p.muted,
                        fontSize: 11.5,
                        height: 1.4,
                      ),
                    ),
                    const SizedBox(height: 7),
                    Wrap(
                      spacing: 6,
                      runSpacing: 4,
                      crossAxisAlignment: WrapCrossAlignment.center,
                      children: [
                        _PanelPill(
                          label: persona?.initialized == true
                              ? '引导已完成'
                              : '待初始化',
                          color: p.muted,
                          tint: p.surface,
                        ),
                        if (updatedAt != null)
                          Text(
                            '更新于 ${formatMessageTime(updatedAt)}',
                            style: TextStyle(color: p.muted, fontSize: 11),
                          ),
                      ],
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 6),
              Icon(Icons.chevron_right, size: 18, color: p.muted),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildMemoryCard(AppPalette p) {
    final snapshot = _memory;
    if (snapshot == null && _memoryLoading) {
      return const _PanelLoadingTile(label: '正在载入 MEMORY.md…');
    }
    if (snapshot == null) {
      return Card(
        child: Padding(
          padding: const EdgeInsets.all(18),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                'MEMORY.md',
                style: TextStyle(
                  color: p.ink,
                  fontSize: 14,
                  fontWeight: FontWeight.w600,
                  fontFamily: 'monospace',
                ),
              ),
              const SizedBox(height: 6),
              Text(
                '长期记忆暂时不可用，稍后可下拉刷新。',
                style: TextStyle(color: p.muted, fontSize: 12),
              ),
            ],
          ),
        ),
      );
    }

    final lastChangedAt = snapshot.lastChangedAt;
    return Card(
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        key: const Key('panel_memory_card'),
        onTap: () async {
          await context.push('/memory-doc');
          if (mounted) {
            unawaited(_loadMemory());
          }
        },
        child: IntrinsicHeight(
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Container(
                width: 6,
                decoration: BoxDecoration(
                  gradient: LinearGradient(
                    begin: Alignment.topCenter,
                    end: Alignment.bottomCenter,
                    colors: [
                      p.accent.withValues(alpha: 0.8),
                      p.focus.withValues(alpha: 0.8),
                    ],
                  ),
                ),
              ),
              Expanded(
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(14, 14, 14, 13),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Icon(
                            Icons.description_outlined,
                            size: 15,
                            color: p.accent,
                          ),
                          const SizedBox(width: 7),
                          Text(
                            'MEMORY.md',
                            style: TextStyle(
                              color: p.ink,
                              fontSize: 13,
                              fontWeight: FontWeight.w600,
                              fontFamily: 'monospace',
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 11),
                      _RuledLines(color: p.line),
                      const SizedBox(height: 9),
                      Text(
                        '${snapshot.statementCount} 条陈述 · '
                        '${snapshot.inferenceCount} 条推测 · 不展示正文',
                        style: TextStyle(color: p.muted, fontSize: 11.5),
                      ),
                      const SizedBox(height: 7),
                      Wrap(
                        spacing: 6,
                        runSpacing: 4,
                        crossAxisAlignment: WrapCrossAlignment.center,
                        children: [
                          if (snapshot.needsReview)
                            _PanelPill(
                              label: '清单较长 · 已暂停自动推测',
                              color: p.warning,
                              tint: p.warningTint,
                            ),
                          Text(
                            lastChangedAt == null
                                ? '尚无变更记录'
                                : '最近变更 ${formatMessageTime(lastChangedAt)}',
                            style: TextStyle(color: p.muted, fontSize: 11),
                          ),
                        ],
                      ),
                    ],
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  List<ScheduledTaskSummary> _sortedTasks(List<ScheduledTaskSummary> jobs) {
    final sorted = List<ScheduledTaskSummary>.of(jobs);
    sorted.sort((a, b) {
      final byStatus = a.statusRank.compareTo(b.statusRank);
      if (byStatus != 0) return byStatus;
      final aNext = a.nextRunAt;
      final bNext = b.nextRunAt;
      if (aNext != null && bNext != null && aNext != bNext) {
        return aNext.compareTo(bNext);
      }
      if (aNext == null && bNext != null) return 1;
      if (aNext != null && bNext == null) return -1;
      return b.updatedAt.compareTo(a.updatedAt);
    });
    return sorted;
  }

  String _lastRunStatusLabel(String? status) {
    switch (status) {
      case 'succeeded':
        return '成功';
      case 'failed':
        return '失败';
      case 'skipped':
        return '已跳过';
      case 'running':
        return '运行中';
      default:
        return '尚未运行';
    }
  }

  String? _failureLine(List<TaskRunSummary>? runs) {
    if (runs == null) return null;
    for (final run in runs) {
      if (run.status != 'failed') continue;
      final summary = run.errorSummary?.trim() ?? '';
      if (summary.isEmpty) continue;
      final firstLine = summary.split('\n').first.trim();
      return firstLine.isEmpty ? null : firstLine;
    }
    return null;
  }

  String _formatClock(DateTime time) {
    final hh = time.hour.toString().padLeft(2, '0');
    final mm = time.minute.toString().padLeft(2, '0');
    return '$hh:$mm';
  }

  String _formatRelativeMoment(int epochMs) {
    final dt = DateTime.fromMillisecondsSinceEpoch(epochMs).toLocal();
    final now = DateTime.now();
    final today = DateTime(now.year, now.month, now.day);
    final target = DateTime(dt.year, dt.month, dt.day);
    final hh = dt.hour.toString().padLeft(2, '0');
    final mm = dt.minute.toString().padLeft(2, '0');
    final days = target.difference(today).inDays;
    if (days == 0) return '今天 $hh:$mm';
    if (days == 1) return '明天 $hh:$mm';
    if (days == -1) return '昨天 $hh:$mm';
    if (dt.year == now.year) return '${dt.month}月${dt.day}日 $hh:$mm';
    return '${dt.year}-${dt.month.toString().padLeft(2, '0')}-'
        '${dt.day.toString().padLeft(2, '0')} $hh:$mm';
  }
}

class _PanelPill extends StatelessWidget {
  const _PanelPill({
    required this.label,
    required this.color,
    required this.tint,
  });

  final String label;
  final Color color;
  final Color tint;

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
      decoration: BoxDecoration(
        color: tint,
        borderRadius: BorderRadius.circular(999),
        border: Border.all(
          color: tint == p.surface ? p.line : Colors.transparent,
        ),
      ),
      child: Text(
        label,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(
          color: color,
          fontSize: 10.5,
          fontWeight: FontWeight.w600,
        ),
      ),
    );
  }
}

class _PanelLoadingTile extends StatelessWidget {
  const _PanelLoadingTile({required this.label});

  final String label;

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    return Card(
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 34),
        child: Row(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            Icon(Icons.hourglass_empty_rounded, size: 16, color: p.muted),
            const SizedBox(width: 10),
            Text(label, style: TextStyle(color: p.muted, fontSize: 12.5)),
          ],
        ),
      ),
    );
  }
}

class _RuledLines extends StatelessWidget {
  const _RuledLines({required this.color});

  final Color color;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      height: 22,
      child: Column(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          for (var i = 0; i < 3; i++)
            FractionallySizedBox(
              widthFactor: i == 0 ? 0.72 : 1,
              alignment: Alignment.centerLeft,
              child: Container(height: 1, color: color.withValues(alpha: 0.8)),
            ),
        ],
      ),
    );
  }
}
