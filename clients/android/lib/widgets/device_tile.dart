import 'package:material_ui/material_ui.dart';

import '../common/app_theme.dart';
import '../models/device_info.dart';

class DeviceTile extends StatelessWidget {
  const DeviceTile({
    super.key,
    required this.device,
    required this.revoking,
    this.onRevoke,
  });

  final DeviceInfo device;
  final bool revoking;
  final VoidCallback? onRevoke;

  IconData _platformIcon() {
    switch (device.platform) {
      case 'android':
        return Icons.phone_android;
      case 'ios':
        return Icons.phone_iphone;
      case 'macos':
        return Icons.laptop_mac;
      default:
        return Icons.devices_other;
    }
  }

  static String _formatTimestamp(DateTime dt) {
    final local = dt.toLocal();
    final y = local.year.toString().padLeft(4, '0');
    final m = local.month.toString().padLeft(2, '0');
    final d = local.day.toString().padLeft(2, '0');
    final hh = local.hour.toString().padLeft(2, '0');
    final mm = local.minute.toString().padLeft(2, '0');
    return '$y-$m-$d $hh:$mm';
  }

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 12),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Container(
            width: 38,
            height: 38,
            decoration: BoxDecoration(
              color: device.current ? p.tint : p.surface,
              borderRadius: BorderRadius.circular(10),
              border: Border.all(color: p.line),
            ),
            child: Icon(
              _platformIcon(),
              size: 20,
              color: device.current ? p.focus : p.accent,
            ),
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Wrap(
                  spacing: 8,
                  runSpacing: 4,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    Text(
                      device.deviceName,
                      style: TextStyle(
                        color: p.ink,
                        fontSize: 15,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    _Badge(
                      label: device.platformLabel,
                      background: p.surface,
                      foreground: p.muted,
                      borderColor: p.line,
                    ),
                    if (device.current)
                      _Badge(
                        label: '当前设备',
                        background: p.tint,
                        foreground: p.focus,
                      ),
                  ],
                ),
                const SizedBox(height: 4),
                Text(
                  '登录：${_formatTimestamp(device.createdDateTime)}',
                  style: TextStyle(color: p.muted, fontSize: 12.5),
                ),
                const SizedBox(height: 2),
                Text(
                  '活跃：${_formatTimestamp(device.lastSeenDateTime)}',
                  style: TextStyle(color: p.muted, fontSize: 12.5),
                ),
              ],
            ),
          ),
          if (!device.current && onRevoke != null) ...[
            const SizedBox(width: 8),
            TextButton(
              onPressed: revoking ? null : onRevoke,
              style: TextButton.styleFrom(
                foregroundColor: p.warning,
                padding: const EdgeInsets.symmetric(horizontal: 10),
                minimumSize: const Size(44, 38),
              ),
              child: revoking
                  ? SizedBox(
                      width: 16,
                      height: 16,
                      child: CircularProgressIndicator(
                        strokeWidth: 2,
                        color: p.warning,
                      ),
                    )
                  : const Text('吊销'),
            ),
          ],
        ],
      ),
    );
  }
}

class _Badge extends StatelessWidget {
  const _Badge({
    required this.label,
    required this.background,
    required this.foreground,
    this.borderColor,
  });

  final String label;
  final Color background;
  final Color foreground;
  final Color? borderColor;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
      decoration: BoxDecoration(
        color: background,
        borderRadius: BorderRadius.circular(999),
        border: borderColor != null ? Border.all(color: borderColor!) : null,
      ),
      child: Text(
        label,
        style: TextStyle(
          color: foreground,
          fontSize: 11.5,
          fontWeight: FontWeight.w600,
        ),
      ),
    );
  }
}
