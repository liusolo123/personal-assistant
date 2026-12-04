import 'dart:async';

import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../common/api_client.dart';
import '../common/app_theme.dart';
import '../common/native_bridge.dart';
import '../common/push_service.dart';
import '../models/device_info.dart';
import '../models/thread_models.dart';
import '../states/auth_state.dart';
import '../states/directory_state.dart';
import '../states/settings_state.dart';
import '../widgets/app_banner.dart';
import '../widgets/device_tile.dart';
import '../widgets/floating_glass_surface.dart';

class SettingsPage extends StatefulWidget {
  const SettingsPage({super.key});

  @override
  State<SettingsPage> createState() => _SettingsPageState();
}

class _SettingsPageState extends State<SettingsPage>
    with WidgetsBindingObserver {
  List<DeviceInfo> _devices = const [];
  bool _loadingDevices = true;
  String? _devicesError;
  final Set<String> _revokingIds = <String>{};
  final Set<String> _restoringThreadIds = <String>{};
  bool _archivedExpanded = false;
  bool _loggingOut = false;
  bool _syncingAlarms = false;
  bool? _githubConfigured;
  bool _githubStatusChecked = false;
  PermissionStatus _permissions = const PermissionStatus();

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      _loadDevices();
      _refreshPermissions();
      _loadGitHubStatus();
    });
  }

  Future<void> _loadGitHubStatus() async {
    try {
      final status = await context.read<AuthState>().api.getGitHubStatus();
      if (!mounted) return;
      setState(() {
        _githubConfigured = status.configured;
        _githubStatusChecked = true;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _githubConfigured = null;
        _githubStatusChecked = true;
      });
    }
  }

  Future<void> _openGitHub() async {
    await context.push('/github');
    if (!mounted) return;
    await _loadGitHubStatus();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed && mounted) {
      _refreshPermissions();
    }
  }

  Future<void> _refreshPermissions() async {
    final bridge = context.read<NativeBridge>();
    final status = await bridge.getPermissionStatus();
    if (!mounted) return;
    setState(() {
      _permissions = status;
    });
  }

  Future<void> _loadDevices() async {
    setState(() {
      _loadingDevices = true;
      _devicesError = null;
    });
    try {
      final devices = await context.read<AuthState>().listDevices();
      if (!mounted) return;
      setState(() {
        _devices = devices;
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _devicesError = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _devicesError = '加载设备列表失败，请稍后重试。';
      });
    } finally {
      if (mounted) {
        setState(() {
          _loadingDevices = false;
        });
      }
    }
  }

  Future<void> _syncAlarmsNow() async {
    if (_syncingAlarms) return;
    final coordinator = context.read<PushServiceCoordinator?>();
    if (coordinator == null) return;
    setState(() {
      _syncingAlarms = true;
    });
    try {
      final count = await coordinator.syncAlarmsSafely();
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('已同步 $count 条本地精准提醒闹钟')),
      );
    } finally {
      if (mounted) {
        setState(() {
          _syncingAlarms = false;
        });
      }
    }
  }

  Future<void> _pickDndTime({required bool isStart}) async {
    final settings = context.read<SettingsState>();
    final initial = isStart ? settings.dndStartTime : settings.dndEndTime;
    final picked = await showTimePicker(
      context: context,
      initialTime: initial,
      helpText: isStart ? '选择免打扰开始时间' : '选择免打扰结束时间',
    );
    if (picked == null || !mounted) return;
    final minutes = picked.hour * 60 + picked.minute;
    await settings.setDndWindow(
      startMinutes: isStart ? minutes : settings.dndStartMinutes,
      endMinutes: isStart ? settings.dndEndMinutes : minutes,
    );
  }

  Future<void> _confirmAndRevoke(DeviceInfo device) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) {
        return AlertDialog(
          title: const Text('吊销设备'),
          content: Text('确定要吊销「${device.deviceName}」吗？该设备的令牌将立即失效并断开连接。'),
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
              child: const Text('确认吊销'),
            ),
          ],
        );
      },
    );
    if (confirmed != true || !mounted) return;

    setState(() {
      _revokingIds.add(device.id);
    });
    try {
      await context.read<AuthState>().revokeDevice(device.id);
      if (!mounted) return;
      setState(() {
        _devices = _devices.where((item) => item.id != device.id).toList();
      });
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('已吊销设备「${device.deviceName}」')),
      );
    } on ApiException catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(e.message)),
      );
    } finally {
      if (mounted) {
        setState(() {
          _revokingIds.remove(device.id);
        });
      }
    }
  }

  Future<void> _confirmAndLogout() async {
    if (_loggingOut) return;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) {
        return AlertDialog(
          title: const Text('退出登录'),
          content: const Text('确定要退出当前设备吗？退出后将吊销本机设备令牌并返回登录页。'),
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
              child: const Text('退出登录'),
            ),
          ],
        );
      },
    );
    if (confirmed != true || !mounted) return;

    setState(() {
      _loggingOut = true;
    });
    try {
      await context.read<AuthState>().logout();
    } finally {
      if (mounted) {
        setState(() {
          _loggingOut = false;
        });
      }
    }
  }

  Future<void> _restoreArchivedThread(ThreadRow thread) async {
    if (_restoringThreadIds.contains(thread.id)) return;
    setState(() {
      _restoringThreadIds.add(thread.id);
    });
    try {
      await context.read<DirectoryState>().restoreThread(thread.id);
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('已恢复「${thread.title}」到侧栏')),
      );
    } on ApiException catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(e.message)));
    } finally {
      if (mounted) {
        setState(() {
          _restoringThreadIds.remove(thread.id);
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    final auth = context.watch<AuthState>();
    final directory = context.watch<DirectoryState>();
    final settings = context.watch<SettingsState>();
    final bridge = context.read<NativeBridge>();
    final session = auth.session;
    final archivedThreads = directory.archivedThreads;
    final safeTop = MediaQuery.paddingOf(context).top;
    final bgColor = Theme.of(context).scaffoldBackgroundColor;

    return Scaffold(
      body: Stack(
        children: [
          RefreshIndicator(
            edgeOffset: safeTop + 68,
            onRefresh: () async {
              await Future.wait([
                _loadDevices(),
                _refreshPermissions(),
                _loadGitHubStatus(),
              ]);
            },
            child: ListView(
              padding: EdgeInsets.fromLTRB(16, safeTop + 72, 16, 48),
              children: [
                Card(
                  child: ListTile(
                    key: const Key('settings_persona_entry'),
                    leading: Icon(Icons.badge_outlined, color: p.focus),
                    title: Text(
                      '角色设定',
                      style: TextStyle(
                        color: p.ink,
                        fontSize: 15,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    subtitle: Text(
                      '称呼、回复风格与基础角色设定',
                      style: TextStyle(color: p.muted, fontSize: 12.5),
                    ),
                    trailing: Icon(Icons.chevron_right, color: p.muted),
                    onTap: () => context.push('/persona'),
                  ),
                ),
                const SizedBox(height: 14),
                Card(
                  child: ListTile(
                    key: const Key('settings_github_entry'),
                    leading: Icon(Icons.code, color: p.focus),
                    title: Text(
                      'GitHub 代码仓',
                      style: TextStyle(
                        color: p.ink,
                        fontSize: 15,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    subtitle: Text(
                      !_githubStatusChecked
                          ? '正在检查连接状态…'
                          : _githubConfigured == null
                              ? '点击管理 GitHub 只读访问令牌'
                              : _githubConfigured!
                                  ? '已连接，可管理只读访问令牌'
                                  : '未配置，点击添加只读访问令牌',
                      style: TextStyle(color: p.muted, fontSize: 12.5),
                    ),
                    trailing: Icon(Icons.chevron_right, color: p.muted),
                    onTap: () => unawaited(_openGitHub()),
                  ),
                ),
                const SizedBox(height: 14),
                Card(
              child: Padding(
                padding: const EdgeInsets.all(18),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '外观主题',
                      style: TextStyle(
                        color: p.ink,
                        fontSize: 16,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 12),
                    SizedBox(
                      width: double.infinity,
                      child: SegmentedButton<ThemeMode>(
                        key: const Key('theme_mode_selector'),
                        showSelectedIcon: false,
                        segments: const [
                          ButtonSegment<ThemeMode>(
                            value: ThemeMode.system,
                            label: Text('跟随系统'),
                          ),
                          ButtonSegment<ThemeMode>(
                            value: ThemeMode.light,
                            label: Text('浅色'),
                          ),
                          ButtonSegment<ThemeMode>(
                            value: ThemeMode.dark,
                            label: Text('深色'),
                          ),
                        ],
                        selected: {settings.themeMode},
                        onSelectionChanged: (selection) {
                          if (selection.isNotEmpty) {
                            settings.setThemeMode(selection.first);
                          }
                        },
                      ),
                    ),
                  ],
                ),
              ),
            ),
            const SizedBox(height: 14),
            Card(
              child: Padding(
                padding: const EdgeInsets.all(18),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    InkWell(
                      key: const Key('archived_threads_toggle'),
                      borderRadius: BorderRadius.circular(8),
                      onTap: () {
                        setState(() {
                          _archivedExpanded = !_archivedExpanded;
                        });
                      },
                      child: Padding(
                        padding: const EdgeInsets.symmetric(vertical: 2),
                        child: Row(
                          children: [
                            Text(
                              '已归档会话',
                              style: TextStyle(
                                color: p.ink,
                                fontSize: 16,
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
                                '${archivedThreads.length}',
                                style: TextStyle(
                                  color: p.focus,
                                  fontSize: 12,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            ),
                            const Spacer(),
                            Text(
                              _archivedExpanded ? '收起' : '展开',
                              style: TextStyle(
                                color: p.action,
                                fontSize: 13,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                    const SizedBox(height: 6),
                    Text(
                      '归档的旁聊不再显示在侧栏列表中，可在此处随时查看记录或恢复至侧栏。',
                      style: TextStyle(
                        color: p.muted,
                        fontSize: 12.5,
                        height: 1.45,
                      ),
                    ),
                    if (_archivedExpanded) ...[
                      const SizedBox(height: 10),
                      if (archivedThreads.isEmpty)
                        Padding(
                          padding: const EdgeInsets.symmetric(vertical: 8),
                          child: Text(
                            '暂无已归档会话。',
                            style: TextStyle(color: p.muted, fontSize: 13.5),
                          ),
                        )
                      else
                        ListView.separated(
                          shrinkWrap: true,
                          physics: const NeverScrollableScrollPhysics(),
                          itemCount: archivedThreads.length,
                          separatorBuilder: (_, _) => const Divider(),
                          itemBuilder: (context, index) {
                            final thread = archivedThreads[index];
                            final restoring =
                                _restoringThreadIds.contains(thread.id);
                            return Padding(
                              padding: const EdgeInsets.symmetric(vertical: 8),
                              child: Row(
                                children: [
                                  Expanded(
                                    child: Text(
                                      thread.title,
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: TextStyle(
                                        color: p.ink,
                                        fontSize: 14,
                                        fontWeight: FontWeight.w500,
                                      ),
                                    ),
                                  ),
                                  const SizedBox(width: 8),
                                  OutlinedButton(
                                    onPressed: () =>
                                        context.go('/chat/${thread.id}'),
                                    style: OutlinedButton.styleFrom(
                                      minimumSize: const Size(0, 32),
                                      padding: const EdgeInsets.symmetric(
                                        horizontal: 10,
                                      ),
                                      textStyle: const TextStyle(
                                        fontSize: 12.5,
                                        fontWeight: FontWeight.w500,
                                      ),
                                    ),
                                    child: const Text('查看'),
                                  ),
                                  const SizedBox(width: 6),
                                  FilledButton.tonal(
                                    onPressed: restoring
                                        ? null
                                        : () => _restoreArchivedThread(thread),
                                    style: FilledButton.styleFrom(
                                      backgroundColor: p.tint,
                                      foregroundColor: p.focus,
                                      minimumSize: const Size(0, 32),
                                      padding: const EdgeInsets.symmetric(
                                        horizontal: 10,
                                      ),
                                      shape: RoundedRectangleBorder(
                                        borderRadius: BorderRadius.circular(10),
                                      ),
                                      textStyle: const TextStyle(
                                        fontSize: 12.5,
                                        fontWeight: FontWeight.w600,
                                      ),
                                    ),
                                    child: Text(restoring ? '恢复中…' : '恢复'),
                                  ),
                                ],
                              ),
                            );
                          },
                        ),
                    ],
                  ],
                ),
              ),
            ),
            const SizedBox(height: 14),
            Card(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(18, 14, 14, 14),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '主动推送与本地闹钟',
                      style: TextStyle(
                        color: p.ink,
                        fontSize: 16,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 4),
                    SwitchListTile(
                      key: const Key('realtime_push_switch'),
                      contentPadding: EdgeInsets.zero,
                      title: const Text('实时后台连接'),
                      subtitle: Text(
                        '通过低功耗前台服务维持聚合事件流；关闭后常驻通知消失，本地精准闹钟仍有效。',
                        style: TextStyle(color: p.muted, fontSize: 12.5),
                      ),
                      value: settings.realtimePushEnabled,
                      onChanged: settings.setRealtimePushEnabled,
                    ),
                    const Divider(),
                    SwitchListTile(
                      key: const Key('dnd_switch'),
                      contentPadding: EdgeInsets.zero,
                      title: const Text('免打扰时段'),
                      subtitle: Text(
                        '时段内通知静默入栏（不响铃、不横幅弹窗），不丢失消息。',
                        style: TextStyle(color: p.muted, fontSize: 12.5),
                      ),
                      value: settings.dndEnabled,
                      onChanged: settings.setDndEnabled,
                    ),
                    if (settings.dndEnabled) ...[
                      const SizedBox(height: 6),
                      Row(
                        children: [
                          Expanded(
                            child: OutlinedButton.icon(
                              onPressed: () => _pickDndTime(isStart: true),
                              icon: const Icon(Icons.bedtime_outlined, size: 16),
                              label: Text(
                                '开始 ${SettingsState.formatMinutes(settings.dndStartMinutes)}',
                              ),
                            ),
                          ),
                          const SizedBox(width: 10),
                          Expanded(
                            child: OutlinedButton.icon(
                              onPressed: () => _pickDndTime(isStart: false),
                              icon: const Icon(Icons.wb_sunny_outlined, size: 16),
                              label: Text(
                                '结束 ${SettingsState.formatMinutes(settings.dndEndMinutes)}',
                              ),
                            ),
                          ),
                        ],
                      ),
                    ],
                    const SizedBox(height: 10),
                    OutlinedButton.icon(
                      onPressed: _syncingAlarms ? null : _syncAlarmsNow,
                      icon: _syncingAlarms
                          ? const SizedBox(
                              width: 15,
                              height: 15,
                              child: CircularProgressIndicator(strokeWidth: 2),
                            )
                          : const Icon(Icons.alarm_on_outlined, size: 18),
                      label: const Text('立即同步本地精准闹钟'),
                    ),
                  ],
                ),
              ),
            ),
            const SizedBox(height: 14),
            Card(
              child: Padding(
                padding: const EdgeInsets.all(18),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Expanded(
                          child: Text(
                            '小米 HyperOS 与后台权限',
                            style: TextStyle(
                              color: p.ink,
                              fontSize: 16,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ),
                        IconButton(
                          tooltip: '刷新权限状态',
                          onPressed: _refreshPermissions,
                          icon: const Icon(Icons.refresh, size: 19),
                        ),
                      ],
                    ),
                    Text(
                      '国内无 GMS 环境下，建议开启通知权限、省电策略无限制、自启动与精准闹钟，确保锁屏和杀进程后仍可准点提醒。',
                      style: TextStyle(
                        color: p.muted,
                        fontSize: 12.5,
                        height: 1.45,
                      ),
                    ),
                    const SizedBox(height: 12),
                    _PermissionRow(
                      label: '系统通知权限',
                      granted: _permissions.notificationsGranted,
                      actionLabel: _permissions.notificationsGranted ? '设置' : '开启',
                      onTap: () => unawaited(
                        bridge.requestNotificationPermission(),
                      ),
                    ),
                    const Divider(),
                    _PermissionRow(
                      label: '省电策略（无限制）',
                      granted: _permissions.ignoringBatteryOptimizations,
                      actionLabel: '前往设置',
                      onTap: () => unawaited(bridge.openBatterySettings()),
                    ),
                    const Divider(),
                    _PermissionRow(
                      label: '自启动管理',
                      granted: null,
                      actionLabel: '前往设置',
                      onTap: () => unawaited(bridge.openAutoStartSettings()),
                    ),
                    const Divider(),
                    _PermissionRow(
                      label: '闹钟与提醒权限',
                      granted: _permissions.exactAlarmGranted,
                      actionLabel: _permissions.exactAlarmGranted ? '已开启' : '前往设置',
                      onTap: () => unawaited(bridge.openExactAlarmSettings()),
                    ),
                  ],
                ),
              ),
            ),
            const SizedBox(height: 14),
            Card(
              child: Padding(
                padding: const EdgeInsets.all(18),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '当前账号',
                      style: TextStyle(
                        color: p.ink,
                        fontSize: 16,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 12),
                    _AccountRow(label: '账号', value: session?.username ?? '-'),
                    const SizedBox(height: 8),
                    _AccountRow(label: '当前设备', value: session?.deviceName ?? '-'),
                    const SizedBox(height: 8),
                    _AccountRow(label: '服务地址', value: session?.serverUrl ?? '-'),
                  ],
                ),
              ),
            ),
            const SizedBox(height: 14),
            Card(
              child: Padding(
                padding: const EdgeInsets.all(18),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Expanded(
                          child: Text(
                            '已登录设备',
                            style: TextStyle(
                              color: p.ink,
                              fontSize: 16,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ),
                        IconButton(
                          key: const Key('refresh_devices_button'),
                          tooltip: '刷新设备列表',
                          onPressed: _loadingDevices ? null : _loadDevices,
                          icon: const Icon(Icons.refresh, size: 20),
                        ),
                      ],
                    ),
                    if (_loadingDevices)
                      const Padding(
                        padding: EdgeInsets.symmetric(vertical: 20),
                        child: Center(child: CircularProgressIndicator()),
                      )
                    else if (_devicesError != null) ...[
                      const SizedBox(height: 8),
                      AppBanner(
                        message: _devicesError!,
                        isError: true,
                        trailing: TextButton(
                          onPressed: _loadDevices,
                          child: const Text('重试'),
                        ),
                      ),
                    ] else if (_devices.isEmpty)
                      Padding(
                        padding: const EdgeInsets.symmetric(vertical: 16),
                        child: Text(
                          '暂无已登录设备记录。',
                          style: TextStyle(color: p.muted, fontSize: 13.5),
                        ),
                      )
                    else
                      ListView.separated(
                        shrinkWrap: true,
                        physics: const NeverScrollableScrollPhysics(),
                        itemCount: _devices.length,
                        separatorBuilder: (_, _) => const Divider(),
                        itemBuilder: (context, index) {
                          final device = _devices[index];
                          return DeviceTile(
                            device: device,
                            revoking: _revokingIds.contains(device.id),
                            onRevoke: device.current
                                ? null
                                : () => _confirmAndRevoke(device),
                          );
                        },
                      ),
                  ],
                ),
              ),
            ),
            const SizedBox(height: 18),
            OutlinedButton.icon(
              key: const Key('logout_button'),
              onPressed: _loggingOut ? null : _confirmAndLogout,
              style: OutlinedButton.styleFrom(
                foregroundColor: p.warning,
                side: BorderSide(color: p.warning),
                minimumSize: const Size(double.infinity, 48),
              ),
              icon: _loggingOut
                  ? SizedBox(
                      width: 18,
                      height: 18,
                      child: CircularProgressIndicator(
                        strokeWidth: 2,
                        color: p.warning,
                      ),
                    )
                  : const Icon(Icons.logout),
              label: const Text('退出当前设备登录'),
            ),
          ],
        ),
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
                    '设置',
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
                    buttonKey: const Key('settings_back_button'),
                    onTap: () {
                      if (context.canPop()) {
                        context.pop();
                      } else {
                        context.go('/chat/main');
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
}

class _PermissionRow extends StatelessWidget {
  const _PermissionRow({
    required this.label,
    required this.granted,
    required this.actionLabel,
    required this.onTap,
  });

  final String label;
  final bool? granted;
  final String actionLabel;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 6),
      child: Row(
        children: [
          if (granted != null) ...[
            Icon(
              granted! ? Icons.check_circle_outline : Icons.warning_amber_rounded,
              size: 18,
              color: granted! ? const Color(0xFF2E9E5B) : p.warning,
            ),
            const SizedBox(width: 8),
          ],
          Expanded(
            child: Text(
              label,
              style: TextStyle(
                color: p.ink,
                fontSize: 14,
                fontWeight: FontWeight.w500,
              ),
            ),
          ),
          TextButton(
            onPressed: onTap,
            child: Text(actionLabel),
          ),
        ],
      ),
    );
  }
}

class _AccountRow extends StatelessWidget {
  const _AccountRow({
    required this.label,
    required this.value,
  });

  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        SizedBox(
          width: 72,
          child: Text(
            label,
            style: TextStyle(color: p.muted, fontSize: 13.5),
          ),
        ),
        const SizedBox(width: 8),
        Expanded(
          child: Text(
            value,
            style: TextStyle(
              color: p.ink,
              fontSize: 13.5,
              fontWeight: FontWeight.w500,
            ),
          ),
        ),
      ],
    );
  }
}
