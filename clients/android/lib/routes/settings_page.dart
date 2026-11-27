import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../common/api_client.dart';
import '../common/app_theme.dart';
import '../models/device_info.dart';
import '../states/auth_state.dart';
import '../states/settings_state.dart';
import '../widgets/app_banner.dart';
import '../widgets/device_tile.dart';

class SettingsPage extends StatefulWidget {
  const SettingsPage({super.key});

  @override
  State<SettingsPage> createState() => _SettingsPageState();
}

class _SettingsPageState extends State<SettingsPage> {
  List<DeviceInfo> _devices = const [];
  bool _loadingDevices = true;
  String? _devicesError;
  final Set<String> _revokingIds = <String>{};
  bool _loggingOut = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _loadDevices();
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

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    final auth = context.watch<AuthState>();
    final settings = context.watch<SettingsState>();
    final session = auth.session;

    return Scaffold(
      appBar: AppBar(
        title: const Text('设置'),
      ),
      body: RefreshIndicator(
        onRefresh: _loadDevices,
        child: ListView(
          padding: const EdgeInsets.fromLTRB(16, 16, 16, 48),
          children: [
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
