import 'package:material_ui/material_ui.dart';

class AppPalette {
  const AppPalette({
    required this.paper,
    required this.surface,
    required this.sidebar,
    required this.ink,
    required this.muted,
    required this.line,
    required this.accent,
    required this.inputLine,
    required this.tint,
    required this.focus,
    required this.action,
    required this.actionInk,
    required this.warning,
    required this.warningTint,
  });

  final Color paper;
  final Color surface;
  final Color sidebar;
  final Color ink;
  final Color muted;
  final Color line;
  final Color accent;
  final Color inputLine;
  final Color tint;
  final Color focus;
  final Color action;
  final Color actionInk;
  final Color warning;
  final Color warningTint;

  static const light = AppPalette(
    paper: Color(0xFFFFFFFF),
    surface: Color(0xFFF5F9FF),
    sidebar: Color(0xFFF6F8FC),
    ink: Color(0xFF202734),
    muted: Color(0xFF505D70),
    line: Color(0xFFD7E3F0),
    accent: Color(0xFF4F78A6),
    inputLine: Color(0xFF7B8EA6),
    tint: Color(0xFFE5F0FF),
    focus: Color(0xFF2E63A0),
    action: Color(0xFF1262CA),
    actionInk: Color(0xFFFFFFFF),
    warning: Color(0xFFB3382C),
    warningTint: Color(0xFFFDF0EE),
  );

  static const dark = AppPalette(
    paper: Color(0xFF161A21),
    surface: Color(0xFF1D242E),
    sidebar: Color(0xFF12161D),
    ink: Color(0xFFEDF2F8),
    muted: Color(0xFFAAB8CB),
    line: Color(0xFF303C4C),
    accent: Color(0xFF8EB9E8),
    inputLine: Color(0xFF7187A2),
    tint: Color(0xFF253951),
    focus: Color(0xFFA1CAFF),
    action: Color(0xFF8DC2FF),
    actionInk: Color(0xFF102441),
    warning: Color(0xFFFF9C8E),
    warningTint: Color(0xFF381E1C),
  );
}

class AppTheme {
  const AppTheme._();

  static ThemeData light() => _build(Brightness.light, AppPalette.light);
  static ThemeData dark() => _build(Brightness.dark, AppPalette.dark);

  static AppPalette paletteOf(BuildContext context) {
    return Theme.of(context).brightness == Brightness.dark
        ? AppPalette.dark
        : AppPalette.light;
  }

  static ThemeData _build(Brightness brightness, AppPalette p) {
    final colorScheme = ColorScheme(
      brightness: brightness,
      primary: p.action,
      onPrimary: p.actionInk,
      primaryContainer: p.tint,
      onPrimaryContainer: p.focus,
      secondary: p.accent,
      onSecondary: p.actionInk,
      secondaryContainer: p.surface,
      onSecondaryContainer: p.ink,
      error: p.warning,
      onError: brightness == Brightness.dark ? const Color(0xFF381E1C) : Colors.white,
      errorContainer: p.warningTint,
      onErrorContainer: p.warning,
      surface: p.paper,
      onSurface: p.ink,
      surfaceContainerHighest: p.surface,
      onSurfaceVariant: p.muted,
      outline: p.inputLine,
      outlineVariant: p.line,
    );

    return ThemeData(
      useMaterial3: true,
      brightness: brightness,
      colorScheme: colorScheme,
      scaffoldBackgroundColor: p.sidebar,
      appBarTheme: AppBarTheme(
        backgroundColor: p.paper,
        foregroundColor: p.ink,
        elevation: 0,
        scrolledUnderElevation: 0,
        surfaceTintColor: Colors.transparent,
        shape: Border(bottom: BorderSide(color: p.line)),
        titleTextStyle: TextStyle(
          color: p.ink,
          fontSize: 17,
          fontWeight: FontWeight.w600,
        ),
      ),
      cardTheme: CardThemeData(
        color: p.paper,
        elevation: 0,
        margin: EdgeInsets.zero,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(14),
          side: BorderSide(color: p.line),
        ),
      ),
      dividerTheme: DividerThemeData(
        color: p.line,
        thickness: 1,
        space: 1,
      ),
      inputDecorationTheme: InputDecorationTheme(
        filled: true,
        fillColor: p.paper,
        contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 14),
        hintStyle: TextStyle(color: p.muted),
        labelStyle: TextStyle(color: p.muted),
        border: OutlineInputBorder(
          borderRadius: BorderRadius.circular(10),
          borderSide: BorderSide(color: p.inputLine),
        ),
        enabledBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(10),
          borderSide: BorderSide(color: p.inputLine),
        ),
        focusedBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(10),
          borderSide: BorderSide(color: p.focus, width: 1.8),
        ),
        errorBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(10),
          borderSide: BorderSide(color: p.warning),
        ),
        focusedErrorBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(10),
          borderSide: BorderSide(color: p.warning, width: 1.8),
        ),
      ),
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(
          backgroundColor: p.action,
          foregroundColor: p.actionInk,
          minimumSize: const Size(0, 48),
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(10),
          ),
          textStyle: const TextStyle(
            fontSize: 15,
            fontWeight: FontWeight.w600,
          ),
        ),
      ),
      outlinedButtonTheme: OutlinedButtonThemeData(
        style: OutlinedButton.styleFrom(
          foregroundColor: p.ink,
          side: BorderSide(color: p.line),
          minimumSize: const Size(0, 44),
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(10),
          ),
          textStyle: const TextStyle(
            fontSize: 14,
            fontWeight: FontWeight.w600,
          ),
        ),
      ),
      segmentedButtonTheme: SegmentedButtonThemeData(
        style: ButtonStyle(
          backgroundColor: WidgetStateProperty.resolveWith((states) {
            if (states.contains(WidgetState.selected)) return p.tint;
            return p.surface;
          }),
          foregroundColor: WidgetStateProperty.resolveWith((states) {
            if (states.contains(WidgetState.selected)) return p.focus;
            return p.muted;
          }),
          side: WidgetStatePropertyAll(BorderSide(color: p.line)),
          shape: WidgetStatePropertyAll(
            RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
          ),
        ),
      ),
      snackBarTheme: SnackBarThemeData(
        behavior: SnackBarBehavior.floating,
        backgroundColor: brightness == Brightness.dark ? p.surface : p.ink,
        contentTextStyle: TextStyle(
          color: brightness == Brightness.dark ? p.ink : Colors.white,
        ),
      ),
    );
  }
}
