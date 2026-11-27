import 'package:material_ui/material_ui.dart';

import '../common/app_theme.dart';

class AppBanner extends StatelessWidget {
  const AppBanner({
    super.key,
    required this.message,
    this.isError = false,
    this.trailing,
  });

  final String message;
  final bool isError;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    final background = isError ? p.warningTint : p.surface;
    final borderColor = isError ? p.warning : p.line;
    final foreground = isError ? p.warning : p.muted;

    return Container(
      width: double.infinity,
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
      decoration: BoxDecoration(
        color: background,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: borderColor),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.center,
        children: [
          Icon(
            isError ? Icons.error_outline : Icons.info_outline,
            size: 18,
            color: foreground,
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Text(
              message,
              style: TextStyle(
                color: foreground,
                fontSize: 13.5,
                height: 1.4,
              ),
            ),
          ),
          if (trailing != null) ...[
            const SizedBox(width: 8),
            trailing!,
          ],
        ],
      ),
    );
  }
}
