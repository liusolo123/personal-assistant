import 'dart:async';
import 'dart:convert';

import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../common/api_client.dart';
import '../common/app_theme.dart';
import '../models/memory_models.dart';
import '../states/auth_state.dart';
import '../widgets/app_banner.dart';
import '../widgets/discard_changes_dialog.dart';

/// Raw editor for MEMORY.md, opened from the assistant panel's memory cover.
class MemoryDocPage extends StatefulWidget {
  const MemoryDocPage({super.key});

  @override
  State<MemoryDocPage> createState() => _MemoryDocPageState();
}

class _MemoryDocPageState extends State<MemoryDocPage> {
  final TextEditingController _controller = TextEditingController();

  MemorySnapshot? _baseline;
  bool _loading = false;
  bool _saving = false;
  bool _applyingText = false;
  String? _error;
  MemorySnapshot? _conflictLatest;

  @override
  void initState() {
    super.initState();
    _controller.addListener(_onTextChanged);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _load();
    });
  }

  @override
  void dispose() {
    _controller.removeListener(_onTextChanged);
    _controller.dispose();
    super.dispose();
  }

  void _onTextChanged() {
    if (_applyingText || !mounted) return;
    setState(() {});
  }

  bool get _dirty =>
      _baseline != null && _controller.text != _baseline!.markdown;

  Future<void> _load() async {
    if (_loading) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final snapshot = await context.read<AuthState>().api.getMemory();
      if (!mounted) return;
      _applySnapshot(snapshot);
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _error = '长期记忆暂时不可用，请稍后重试。';
      });
    } finally {
      if (mounted) {
        setState(() {
          _loading = false;
        });
      }
    }
  }

  void _applySnapshot(MemorySnapshot snapshot) {
    _applyingText = true;
    _controller.text = snapshot.markdown;
    _applyingText = false;
    setState(() {
      _baseline = snapshot;
      _error = null;
      _conflictLatest = null;
    });
  }

  Future<void> _save() async {
    if (_saving) return;
    final baseline = _baseline;
    if (baseline == null) return;
    setState(() {
      _saving = true;
      _error = null;
      _conflictLatest = null;
    });
    try {
      final snapshot = await context.read<AuthState>().api.saveMemory(
        version: baseline.version,
        markdown: _controller.text,
      );
      if (!mounted) return;
      _applySnapshot(snapshot);
      ScaffoldMessenger.of(context)
          .showSnackBar(const SnackBar(content: Text('已保存 · 记忆清单已更新')));
    } on ApiException catch (e) {
      if (!mounted) return;
      final latest = _latestFrom(e);
      setState(() {
        if (latest != null) {
          _conflictLatest = latest;
          _error = null;
        } else {
          _error = e.message;
        }
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _error = '保存失败，请稍后重试。';
      });
    } finally {
      if (mounted) {
        setState(() {
          _saving = false;
        });
      }
    }
  }

  MemorySnapshot? _latestFrom(ApiException error) {
    if (error.statusCode != 409) return null;
    final latest = error.payload?['latest'];
    if (latest is! Map) return null;
    final mapped = <String, dynamic>{};
    for (final entry in latest.entries) {
      if (entry.key is String) mapped[entry.key as String] = entry.value;
    }
    return MemorySnapshot.fromJson(mapped);
  }

  void _adoptLatest() {
    final latest = _conflictLatest;
    if (latest == null) return;
    _applySnapshot(latest);
    ScaffoldMessenger.of(context)
        .showSnackBar(const SnackBar(content: Text('已采用最新版，本地草稿已替换')));
  }

  Future<void> _saveOnLatestBase() async {
    final latest = _conflictLatest;
    if (latest == null) return;
    setState(() {
      _baseline = latest;
      _conflictLatest = null;
      _error = null;
    });
    await _save();
  }

  Future<void> _requestClose() async {
    if (_dirty) {
      final discard = await confirmDiscardChanges(
        context,
        message: '你对 MEMORY.md 的改动还没有保存，返回后将丢失。',
      );
      if (!discard || !mounted) return;
    }
    if (!mounted) return;
    if (context.canPop()) {
      context.pop();
    } else {
      context.go('/chat/main');
    }
  }

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    final baseline = _baseline;
    final bytes = utf8.encode(_controller.text).length;

    return PopScope(
      canPop: !_dirty,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop) unawaited(_requestClose());
      },
      child: Scaffold(
        backgroundColor: Theme.of(context).scaffoldBackgroundColor,
        resizeToAvoidBottomInset: true,
        body: SafeArea(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Padding(
                padding: const EdgeInsets.fromLTRB(12, 10, 12, 0),
                child: SizedBox(
                  height: 48,
                  child: Row(
                    children: [
                      IconButton(
                        key: const Key('memory_close_button'),
                        tooltip: '返回',
                        onPressed: _requestClose,
                        padding: EdgeInsets.zero,
                        constraints: const BoxConstraints.tightFor(
                          width: 44,
                          height: 44,
                        ),
                        icon: Icon(
                          Icons.arrow_back_rounded,
                          size: 21,
                          color: p.ink,
                        ),
                      ),
                      const SizedBox(width: 4),
                      Expanded(
                        child: Row(
                          children: [
                            Flexible(
                              child: Text(
                                'MEMORY.md',
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  color: p.ink,
                                  fontSize: 16,
                                  fontWeight: FontWeight.w600,
                                  fontFamily: 'monospace',
                                ),
                              ),
                            ),
                            if (_dirty) ...[
                              const SizedBox(width: 8),
                              Container(
                                key: const Key('memory_dirty_hint'),
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 7,
                                  vertical: 2,
                                ),
                                decoration: BoxDecoration(
                                  color: p.warningTint,
                                  borderRadius: BorderRadius.circular(999),
                                ),
                                child: Row(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    Container(
                                      width: 5,
                                      height: 5,
                                      decoration: BoxDecoration(
                                        color: p.warning,
                                        shape: BoxShape.circle,
                                      ),
                                    ),
                                    const SizedBox(width: 4),
                                    Text(
                                      '未保存',
                                      style: TextStyle(
                                        color: p.warning,
                                        fontSize: 10.5,
                                        fontWeight: FontWeight.w600,
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                            ],
                          ],
                        ),
                      ),
                      const SizedBox(width: 8),
                      FilledButton(
                        key: const Key('memory_save_button'),
                        onPressed: baseline == null || _saving ? null : _save,
                        style: FilledButton.styleFrom(
                          minimumSize: const Size(72, 38),
                          padding: const EdgeInsets.symmetric(horizontal: 16),
                        ),
                        child: _saving
                            ? const SizedBox(
                                width: 16,
                                height: 16,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                ),
                              )
                            : const Text('保存'),
                      ),
                    ],
                  ),
                ),
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
                child: Row(
                  children: [
                    Expanded(
                      child: Text(
                        baseline == null ? '正在载入…' : '版本 ${baseline.version}',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(color: p.muted, fontSize: 11.5),
                      ),
                    ),
                    Text(
                      '$bytes 字节',
                      key: const Key('memory_bytes_label'),
                      style: TextStyle(color: p.muted, fontSize: 11.5),
                    ),
                    const SizedBox(width: 10),
                    Text(
                      '保留两个分节标题',
                      style: TextStyle(color: p.muted, fontSize: 11.5),
                    ),
                  ],
                ),
              ),
              if (_error != null || _conflictLatest != null)
                Padding(
                  padding: const EdgeInsets.fromLTRB(12, 0, 12, 8),
                  child: _conflictLatest != null
                      ? _buildConflictBanner(p)
                      : AppBanner(
                          message: _error!,
                          isError: true,
                          trailing: TextButton(
                            onPressed: () {
                              setState(() {
                                _error = null;
                              });
                            },
                            child: const Text('知道了'),
                          ),
                        ),
                ),
              if (baseline == null)
                Expanded(
                  child: Center(
                    child: _loading
                        ? const CircularProgressIndicator()
                        : TextButton(
                            onPressed: _load,
                            child: const Text('重新加载长期记忆'),
                          ),
                  ),
                )
              else
                Expanded(
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(12, 0, 12, 8),
                    child: Container(
                      decoration: BoxDecoration(
                        color: p.paper,
                        borderRadius: BorderRadius.circular(12),
                        border: Border.all(color: p.line),
                      ),
                      child: TextField(
                        key: const Key('memory_editor_field'),
                        controller: _controller,
                        expands: true,
                        maxLines: null,
                        minLines: null,
                        textAlignVertical: TextAlignVertical.top,
                        keyboardType: TextInputType.multiline,
                        style: TextStyle(
                          color: p.ink,
                          fontSize: 13.5,
                          height: 1.55,
                          fontFamily: 'monospace',
                        ),
                        decoration: const InputDecoration(
                          border: InputBorder.none,
                          contentPadding: EdgeInsets.fromLTRB(12, 10, 12, 10),
                          hintText: 'MEMORY.md 原文',
                        ),
                      ),
                    ),
                  ),
                ),
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 0, 16, 10),
                child: Text(
                  '原文编辑 · 不展示条目视图 · 「## 用户陈述」与「## 推测」必须保留',
                  style: TextStyle(color: p.muted, fontSize: 11),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildConflictBanner(AppPalette p) {
    return Container(
      key: const Key('memory_conflict_banner'),
      width: double.infinity,
      padding: const EdgeInsets.fromLTRB(14, 11, 14, 11),
      decoration: BoxDecoration(
        color: p.warningTint,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: p.warning.withValues(alpha: 0.4)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            '检测到并发修改',
            style: TextStyle(
              color: p.warning,
              fontSize: 12.5,
              fontWeight: FontWeight.w600,
            ),
          ),
          const SizedBox(height: 3),
          Text(
            '助理或网页端已保存了新版本。你的草稿尚未丢失。',
            style: TextStyle(color: p.warning, fontSize: 11.5, height: 1.45),
          ),
          const SizedBox(height: 9),
          Wrap(
            spacing: 8,
            runSpacing: 6,
            children: [
              FilledButton(
                key: const Key('memory_conflict_adopt'),
                onPressed: _adoptLatest,
                style: FilledButton.styleFrom(
                  backgroundColor: p.warning,
                  foregroundColor: Colors.white,
                  minimumSize: const Size(0, 34),
                  padding: const EdgeInsets.symmetric(horizontal: 13),
                  textStyle: const TextStyle(fontSize: 12),
                ),
                child: const Text('采用最新版'),
              ),
              OutlinedButton(
                key: const Key('memory_conflict_keep'),
                onPressed: _saving
                    ? null
                    : () => unawaited(_saveOnLatestBase()),
                style: OutlinedButton.styleFrom(
                  foregroundColor: p.warning,
                  side: BorderSide(color: p.warning.withValues(alpha: 0.5)),
                  minimumSize: const Size(0, 34),
                  padding: const EdgeInsets.symmetric(horizontal: 13),
                  textStyle: const TextStyle(fontSize: 12),
                ),
                child: const Text('保留草稿按最新版基准保存'),
              ),
            ],
          ),
        ],
      ),
    );
  }
}
