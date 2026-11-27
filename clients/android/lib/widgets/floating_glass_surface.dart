import 'dart:ui';

import 'package:material_ui/material_ui.dart';

import '../common/app_theme.dart';

class FloatingGlassSurface extends StatelessWidget {
  const FloatingGlassSurface({
    super.key,
    required this.borderRadius,
    required this.height,
    required this.child,
    required this.onTap,
    this.width,
    this.tooltip,
    this.buttonKey,
  });

  final BorderRadius borderRadius;
  final double? width;
  final double height;
  final Widget child;
  final VoidCallback onTap;
  final String? tooltip;
  final Key? buttonKey;

  @override
  Widget build(BuildContext context) {
    final palette = AppTheme.paletteOf(context);
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final box = Container(
      width: width,
      height: height,
      decoration: BoxDecoration(
        borderRadius: borderRadius,
        boxShadow: isDark
            ? const [
                BoxShadow(
                  color: Color(0x52000000),
                  blurRadius: 16,
                  offset: Offset(0, 6),
                ),
                BoxShadow(
                  color: Color(0x38000000),
                  blurRadius: 28,
                  spreadRadius: 2,
                  offset: Offset(0, 9),
                ),
              ]
            : const [
                BoxShadow(
                  color: Color(0x14000000),
                  blurRadius: 16,
                  offset: Offset(0, 6),
                ),
                BoxShadow(
                  color: Color(0x0D000000),
                  blurRadius: 28,
                  spreadRadius: 2,
                  offset: Offset(0, 9),
                ),
              ],
      ),
      child: ClipRRect(
        borderRadius: borderRadius,
        child: BackdropFilter(
          filter: ImageFilter.blur(sigmaX: 12, sigmaY: 12),
          child: Material(
            color: palette.paper.withValues(alpha: 0.90),
            child: InkWell(
              key: buttonKey,
              borderRadius: borderRadius,
              onTap: onTap,
              child: Container(
                width: width,
                height: height,
                decoration: BoxDecoration(
                  borderRadius: borderRadius,
                  border: Border.all(
                    color: palette.line.withValues(alpha: 0.88),
                  ),
                ),
                alignment: width != null ? Alignment.center : null,
                child: width != null
                    ? child
                    : Center(widthFactor: 1, child: child),
              ),
            ),
          ),
        ),
      ),
    );
    if (tooltip == null) return box;
    return Tooltip(message: tooltip!, child: box);
  }
}
