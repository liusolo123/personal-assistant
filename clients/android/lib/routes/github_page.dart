import 'dart:async';

import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../common/api_client.dart';
import '../common/app_theme.dart';
import '../models/github_models.dart';
import '../states/auth_state.dart';
import '../widgets/app_banner.dart';
import '../widgets/floating_glass_surface.dart';

/// Manages the account's read-only GitHub Fine-grained PAT.
class GitHubPage extends StatefulWidget {
  const GitHubPage({super.key});

  @override
  State<GitHubPage> createState() => _GitHubPageState();
}

class _GitHubPageState extends State<GitHubPage> {
  final TextEditingController _token = TextEditingController();

  GitHubStatus? _status;
  List<GitHubRepository> _repositories = const [];
  int? _tokenExpiresAt;
  int? _checkedAt;
  String? _error;
  bool _loading = true;
  bool _testing = false;
  bool _saving = false;
  bool _clearing = false;
  bool _editing = false;

  ApiClient get _api => context.read<AuthState>().api;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) unawaited(_load());
    });
  }

  @override
  void dispose() {
    _token.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final status = await _api.getGitHubStatus();
      if (!mounted) return;
      setState(() {
        _status = status;
        _loading = false;
        if (!status.configured) {
          _repositories = const [];
          _tokenExpiresAt = null;
          _checkedAt = null;
        }
      });
      if (status.configured) await _refreshConnection();
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.message;
        _loading = false;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _error = '加载 GitHub 代码仓状态失败，请稍后重试。';
        _loading = false;
      });
    }
  }

  Future<void> _refreshConnection() async {
    if (_testing) return;
    setState(() {
      _testing = true;
      _error = null;
    });
    try {
      final connection = await _api.testGitHub();
      if (!mounted) return;
      setState(() {
        _repositories = connection.repositories;
        _tokenExpiresAt = connection.tokenExpiresAt;
        _checkedAt = connection.checkedAt;
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _error = '测试 GitHub 连接失败，请稍后重试。';
      });
    } finally {
      if (mounted) {
        setState(() {
          _testing = false;
        });
      }
    }
  }

  Future<void> _saveToken() async {
    final token = _token.text.trim();
    if (token.isEmpty) {
      setState(() {
        _error = '请输入 GitHub 访问令牌。';
      });
      return;
    }
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      final snapshot = await _api.saveGitHubToken(token);
      if (!mounted) return;
      setState(() {
        _status = GitHubStatus(
          configured: snapshot.configured,
          updatedAt: snapshot.updatedAt,
        );
        _repositories = snapshot.repositories;
        _tokenExpiresAt = snapshot.tokenExpiresAt;
        _checkedAt = snapshot.updatedAt;
        _editing = false;
        _token.clear();
      });
      ScaffoldMessenger.of(context)
          .showSnackBar(const SnackBar(content: Text('GitHub 访问令牌已保存并验证。')));
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _error = '保存 GitHub 访问令牌失败，请稍后重试。';
      });
    } finally {
      if (mounted) {
        setState(() {
          _saving = false;
        });
      }
    }
  }

  Future<void> _clearToken() async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('清除 GitHub 令牌'),
        content: const Text('清除后助理将无法再读取你的 GitHub 仓库，可随时重新配置。'),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(context).pop(false),
            child: const Text('取消'),
          ),
          FilledButton(
            key: const Key('github_clear_confirm_button'),
            onPressed: () => Navigator.of(context).pop(true),
            style: FilledButton.styleFrom(
              backgroundColor: AppTheme.paletteOf(context).warning,
              foregroundColor: Colors.white,
            ),
            child: const Text('确认清除'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    setState(() {
      _clearing = true;
      _error = null;
    });
    try {
      final status = await _api.clearGitHubToken();
      if (!mounted) return;
      setState(() {
        _status = status;
        _repositories = const [];
        _tokenExpiresAt = null;
        _checkedAt = null;
        _editing = false;
        _token.clear();
      });
      ScaffoldMessenger.of(context)
          .showSnackBar(const SnackBar(content: Text('已清除 GitHub 访问令牌。')));
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _error = '清除 GitHub 访问令牌失败，请稍后重试。';
      });
    } finally {
      if (mounted) {
        setState(() {
          _clearing = false;
        });
      }
    }
  }

  void _startReplace() {
    setState(() {
      _editing = true;
      _error = null;
      _token.clear();
    });
  }

  void _cancelReplace() {
    setState(() {
      _editing = false;
      _error = null;
      _token.clear();
    });
  }

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    final safeTop = MediaQuery.paddingOf(context).top;
    final bgColor = Theme.of(context).scaffoldBackgroundColor;
    final configured = _status?.configured == true;

    return Scaffold(
      body: Stack(
        children: [
          ListView(
            padding: EdgeInsets.fromLTRB(16, safeTop + 72, 16, 48),
            children: [
              if (_loading)
                const Padding(
                  padding: EdgeInsets.symmetric(vertical: 40),
                  child: Center(child: CircularProgressIndicator()),
                )
              else
                ..._buildContent(context, p, configured),
            ],
          ),
          Positioned(
            top: 0,
            left: 0,
            right: 0,
            height: safeTop + 68,
            child: IgnorePointer(
              child: DecoratedBox(
                decoration: BoxDecoration(
                  gradient: LinearGradient(
                    begin: Alignment.topCenter,
                    end: Alignment.bottomCenter,
                    stops: const [0.0, 0.72, 1.0],
                    colors: [
                      bgColor,
                      bgColor.withValues(alpha: 0.92),
                      bgColor.withValues(alpha: 0.0),
                    ],
                  ),
                ),
              ),
            ),
          ),
          Positioned(
            top: safeTop + 10,
            left: 14,
            right: 14,
            height: 48,
            child: Stack(
              alignment: Alignment.center,
              children: [
                IgnorePointer(
                  child: Text(
                    'GitHub 代码仓',
                    style: TextStyle(
                      color: p.ink,
                      fontSize: 17,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
                Align(
                  alignment: Alignment.centerLeft,
                  child: FloatingGlassSurface(
                    borderRadius: BorderRadius.circular(24),
                    width: 48,
                    height: 48,
                    tooltip: '返回',
                    buttonKey: const Key('github_back_button'),
                    onTap: () {
                      if (context.canPop()) {
                        context.pop();
                      } else {
                        context.go('/settings');
                      }
                    },
                    child: Icon(
                      Icons.arrow_back_rounded,
                      size: 22,
                      color: p.ink,
                    ),
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  List<Widget> _buildContent(
    BuildContext context,
    AppPalette p,
    bool configured,
  ) {
    return [
      Card(
        child: Padding(
          padding: const EdgeInsets.all(18),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Icon(
                    configured
                        ? Icons.check_circle_outline
                        : Icons.link_off_rounded,
                    size: 20,
                    color: configured ? const Color(0xFF2E9E5B) : p.muted,
                  ),
                  const SizedBox(width: 8),
                  Text(
                    configured ? '已连接' : '未配置',
                    key: const Key('github_status_text'),
                    style: TextStyle(
                      color: p.ink,
                      fontSize: 16,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const Spacer(),
                  if (configured)
                    TextButton.icon(
                      key: const Key('github_test_button'),
                      onPressed: _testing ? null : _refreshConnection,
                      icon: _testing
                          ? const SizedBox(
                              width: 14,
                              height: 14,
                              child: CircularProgressIndicator(strokeWidth: 2),
                            )
                          : const Icon(Icons.refresh, size: 18),
                      label: Text(_testing ? '测试中…' : '测试连接'),
                    ),
                ],
              ),
              if (configured) ...[
                const SizedBox(height: 8),
                _InfoRow(label: '最近更新', value: _formatTime(_status?.updatedAt)),
                _InfoRow(
                  label: 'Token 过期',
                  value: _tokenExpiresAt == null
                      ? '未提供过期时间'
                      : _formatTime(_tokenExpiresAt),
                ),
                _InfoRow(label: '最近检查', value: _formatTime(_checkedAt)),
              ],
            ],
          ),
        ),
      ),
      if (_error != null) ...[
        const SizedBox(height: 14),
        AppBanner(
          key: const Key('github_error_banner'),
          message: _error!,
          isError: true,
          trailing: TextButton(
            onPressed: _loading ? null : _load,
            child: const Text('重试'),
          ),
        ),
      ],
      const SizedBox(height: 14),
      if (!configured)
        ..._buildSetup(context, p)
      else
        ..._buildManage(context, p),
    ];
  }

  List<Widget> _buildSetup(BuildContext context, AppPalette p) {
    return [
      Card(
        child: Padding(
          padding: const EdgeInsets.all(18),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                '所需最小权限',
                style: TextStyle(
                  color: p.ink,
                  fontSize: 15,
                  fontWeight: FontWeight.w600,
                ),
              ),
              const SizedBox(height: 8),
              Text(
                '在 GitHub 创建 Fine-grained Personal Access Token，只勾选需要授权的仓库，并仅授予 Contents: Read-only 与 Metadata: Read-only。令牌只保存在你的账号服务端，不会回显或下发给其他设备。',
                style: TextStyle(color: p.muted, fontSize: 13, height: 1.5),
              ),
              const SizedBox(height: 14),
              _buildTokenField(p, label: 'GitHub 访问令牌'),
              const SizedBox(height: 12),
              FilledButton(
                key: const Key('github_save_button'),
                onPressed: _saving ? null : _saveToken,
                style: FilledButton.styleFrom(
                  minimumSize: const Size.fromHeight(48),
                ),
                child: _saving
                    ? const SizedBox(
                        width: 18,
                        height: 18,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : const Text('保存并测试'),
              ),
            ],
          ),
        ),
      ),
    ];
  }

  List<Widget> _buildManage(BuildContext context, AppPalette p) {
    return [
      Card(
        child: Padding(
          padding: const EdgeInsets.all(18),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                '连接管理',
                style: TextStyle(
                  color: p.ink,
                  fontSize: 15,
                  fontWeight: FontWeight.w600,
                ),
              ),
              const SizedBox(height: 10),
              Row(
                children: [
                  Expanded(
                    child: OutlinedButton(
                      key: const Key('github_replace_button'),
                      onPressed: _saving || _clearing ? null : _startReplace,
                      style: OutlinedButton.styleFrom(
                        minimumSize: const Size.fromHeight(44),
                      ),
                      child: const Text('更换 Token'),
                    ),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: OutlinedButton(
                      key: const Key('github_clear_button'),
                      onPressed: _saving || _clearing ? null : _clearToken,
                      style: OutlinedButton.styleFrom(
                        foregroundColor: p.warning,
                        side: BorderSide(color: p.warning),
                        minimumSize: const Size.fromHeight(44),
                      ),
                      child: _clearing
                          ? SizedBox(
                              width: 16,
                              height: 16,
                              child: CircularProgressIndicator(
                                strokeWidth: 2,
                                color: p.warning,
                              ),
                            )
                          : const Text('清除 Token'),
                    ),
                  ),
                ],
              ),
              if (_editing) ...[
                const SizedBox(height: 16),
                _buildTokenField(p, label: '新的 GitHub 访问令牌'),
                const SizedBox(height: 12),
                Row(
                  children: [
                    Expanded(
                      child: FilledButton(
                        key: const Key('github_save_button'),
                        onPressed: _saving ? null : _saveToken,
                        style: FilledButton.styleFrom(
                          minimumSize: const Size.fromHeight(44),
                        ),
                        child: _saving
                            ? const SizedBox(
                                width: 18,
                                height: 18,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                ),
                              )
                            : const Text('保存新令牌'),
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: OutlinedButton(
                        key: const Key('github_cancel_replace_button'),
                        onPressed: _saving ? null : _cancelReplace,
                        style: OutlinedButton.styleFrom(
                          minimumSize: const Size.fromHeight(44),
                        ),
                        child: const Text('取消'),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                Text(
                  '替换失败时会保留当前仍可用的令牌与仓库列表。',
                  style: TextStyle(color: p.muted, fontSize: 12.5),
                ),
              ],
            ],
          ),
        ),
      ),
      const SizedBox(height: 14),
      Card(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(18, 16, 18, 8),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Text(
                    '可访问仓库',
                    style: TextStyle(
                      color: p.ink,
                      fontSize: 15,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(width: 8),
                  Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 8,
                      vertical: 1,
                    ),
                    decoration: BoxDecoration(
                      color: p.tint,
                      borderRadius: BorderRadius.circular(999),
                    ),
                    child: Text(
                      '${_repositories.length}',
                      style: TextStyle(
                        color: p.focus,
                        fontSize: 12,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                  const Spacer(),
                  if (_testing)
                    const SizedBox(
                      width: 16,
                      height: 16,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    ),
                ],
              ),
              const SizedBox(height: 8),
              if (_repositories.isEmpty)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 14),
                  child: Text(
                    _testing ? '正在刷新授权仓库…' : '当前令牌没有可访问的仓库。',
                    style: TextStyle(color: p.muted, fontSize: 13.5),
                  ),
                )
              else
                ListView.separated(
                  shrinkWrap: true,
                  physics: const NeverScrollableScrollPhysics(),
                  itemCount: _repositories.length,
                  separatorBuilder: (_, _) => const Divider(height: 1),
                  itemBuilder: (context, index) {
                    final repository = _repositories[index];
                    return ListTile(
                      key: Key('github_repo_${repository.fullName}'),
                      contentPadding: EdgeInsets.zero,
                      leading: Icon(
                        repository.isPrivate
                            ? Icons.lock_outline
                            : Icons.public,
                        size: 18,
                        color: p.muted,
                      ),
                      title: Text(
                        repository.fullName,
                        style: TextStyle(
                          color: p.ink,
                          fontSize: 14,
                          fontWeight: FontWeight.w500,
                        ),
                      ),
                      subtitle: Text(
                        '默认分支 ${repository.defaultBranch} · ${repository.isPrivate ? '私有' : '公开'}',
                        style: TextStyle(color: p.muted, fontSize: 12.5),
                      ),
                      trailing: repository.updatedAt == null
                          ? null
                          : Text(
                              _formatTime(repository.updatedAt),
                              style: TextStyle(color: p.muted, fontSize: 11.5),
                            ),
                    );
                  },
                ),
            ],
          ),
        ),
      ),
    ];
  }

  Widget _buildTokenField(AppPalette p, {required String label}) {
    return TextField(
      key: const Key('github_token_field'),
      controller: _token,
      obscureText: true,
      autocorrect: false,
      enableSuggestions: false,
      keyboardType: TextInputType.visiblePassword,
      textInputAction: TextInputAction.done,
      style: TextStyle(color: p.ink, fontSize: 14),
      decoration: InputDecoration(
        labelText: label,
        hintText: 'github_pat_...',
        helperText: '保存后不会回显，可随时更换或清除。',
        helperStyle: TextStyle(color: p.muted, fontSize: 12),
      ),
    );
  }

  static String _formatTime(int? epochMs) {
    if (epochMs == null) return '未知';
    final dt = DateTime.fromMillisecondsSinceEpoch(epochMs).toLocal();
    final month = dt.month.toString().padLeft(2, '0');
    final day = dt.day.toString().padLeft(2, '0');
    final hour = dt.hour.toString().padLeft(2, '0');
    final minute = dt.minute.toString().padLeft(2, '0');
    return '${dt.year}/$month/$day $hour:$minute';
  }
}

class _InfoRow extends StatelessWidget {
  const _InfoRow({required this.label, required this.value});

  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    return Padding(
      padding: const EdgeInsets.only(top: 4),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 76,
            child: Text(label, style: TextStyle(color: p.muted, fontSize: 13)),
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              value,
              style: TextStyle(
                color: p.ink,
                fontSize: 13,
                fontWeight: FontWeight.w500,
              ),
            ),
          ),
        ],
      ),
    );
  }
}
