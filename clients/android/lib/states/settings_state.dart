import 'package:material_ui/material_ui.dart';
import 'package:shared_preferences/shared_preferences.dart';

class SettingsState extends ChangeNotifier {
  SettingsState({this._prefs});

  static const _themeModeKey = 'assistant.settings.theme_mode.v1';
  static const _realtimePushKey = 'assistant.settings.realtime_push.v1';
  static const _dndEnabledKey = 'assistant.settings.dnd_enabled.v1';
  static const _dndStartMinKey = 'assistant.settings.dnd_start_min.v1';
  static const _dndEndMinKey = 'assistant.settings.dnd_end_min.v1';

  SharedPreferences? _prefs;
  ThemeMode _themeMode = ThemeMode.system;
  bool _realtimePushEnabled = true;
  bool _dndEnabled = false;
  int _dndStartMinutes = 23 * 60; // 23:00
  int _dndEndMinutes = 7 * 60; // 07:00

  ThemeMode get themeMode => _themeMode;
  bool get realtimePushEnabled => _realtimePushEnabled;
  bool get dndEnabled => _dndEnabled;
  int get dndStartMinutes => _dndStartMinutes;
  int get dndEndMinutes => _dndEndMinutes;

  TimeOfDay get dndStartTime =>
      TimeOfDay(hour: _dndStartMinutes ~/ 60, minute: _dndStartMinutes % 60);

  TimeOfDay get dndEndTime =>
      TimeOfDay(hour: _dndEndMinutes ~/ 60, minute: _dndEndMinutes % 60);

  static String formatMinutes(int totalMinutes) {
    final h = (totalMinutes ~/ 60).toString().padLeft(2, '0');
    final m = (totalMinutes % 60).toString().padLeft(2, '0');
    return '$h:$m';
  }

  Future<void> restore() async {
    _prefs ??= await SharedPreferences.getInstance();
    _themeMode = _decodeThemeMode(_prefs?.getString(_themeModeKey));
    _realtimePushEnabled = _prefs?.getBool(_realtimePushKey) ?? true;
    _dndEnabled = _prefs?.getBool(_dndEnabledKey) ?? false;
    _dndStartMinutes = _prefs?.getInt(_dndStartMinKey) ?? (23 * 60);
    _dndEndMinutes = _prefs?.getInt(_dndEndMinKey) ?? (7 * 60);
    notifyListeners();
  }

  Future<void> setThemeMode(ThemeMode mode) async {
    if (_themeMode == mode) return;
    _themeMode = mode;
    notifyListeners();
    _prefs ??= await SharedPreferences.getInstance();
    await _prefs?.setString(_themeModeKey, _encodeThemeMode(mode));
  }

  Future<void> setRealtimePushEnabled(bool enabled) async {
    if (_realtimePushEnabled == enabled) return;
    _realtimePushEnabled = enabled;
    notifyListeners();
    _prefs ??= await SharedPreferences.getInstance();
    await _prefs?.setBool(_realtimePushKey, enabled);
  }

  Future<void> setDndEnabled(bool enabled) async {
    if (_dndEnabled == enabled) return;
    _dndEnabled = enabled;
    notifyListeners();
    _prefs ??= await SharedPreferences.getInstance();
    await _prefs?.setBool(_dndEnabledKey, enabled);
  }

  Future<void> setDndWindow({
    required int startMinutes,
    required int endMinutes,
  }) async {
    if (_dndStartMinutes == startMinutes && _dndEndMinutes == endMinutes) {
      return;
    }
    _dndStartMinutes = startMinutes;
    _dndEndMinutes = endMinutes;
    notifyListeners();
    _prefs ??= await SharedPreferences.getInstance();
    await _prefs?.setInt(_dndStartMinKey, startMinutes);
    await _prefs?.setInt(_dndEndMinKey, endMinutes);
  }

  static ThemeMode _decodeThemeMode(String? raw) {
    switch (raw) {
      case 'light':
        return ThemeMode.light;
      case 'dark':
        return ThemeMode.dark;
      default:
        return ThemeMode.system;
    }
  }

  static String _encodeThemeMode(ThemeMode mode) {
    switch (mode) {
      case ThemeMode.light:
        return 'light';
      case ThemeMode.dark:
        return 'dark';
      case ThemeMode.system:
        return 'system';
    }
  }
}
