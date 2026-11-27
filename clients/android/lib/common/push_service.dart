import 'dart:async';

import '../states/auth_state.dart';
import '../states/settings_state.dart';
import 'alarm_mirror.dart';
import 'native_bridge.dart';

class PushServiceCoordinator {
  PushServiceCoordinator({
    required this.authState,
    required this.settingsState,
    this.nativeBridge = const NativeBridge(),
  }) : alarmMirror = AlarmMirror(
          api: authState.api,
          nativeBridge: nativeBridge,
        ) {
    authState.addListener(_syncState);
    settingsState.addListener(_syncState);
    _syncState();
  }

  final AuthState authState;
  final SettingsState settingsState;
  final NativeBridge nativeBridge;
  final AlarmMirror alarmMirror;

  String? _lastRunningKey;

  void _syncState() {
    unawaited(
      nativeBridge.updateDndConfig(
        enabled: settingsState.dndEnabled,
        startMinutes: settingsState.dndStartMinutes,
        endMinutes: settingsState.dndEndMinutes,
      ),
    );

    final session = authState.session;
    if (session == null) {
      if (_lastRunningKey != null) {
        _lastRunningKey = null;
        unawaited(nativeBridge.stopPushService(clearCredentials: true));
        unawaited(alarmMirror.clearAll());
      }
      return;
    }

    if (settingsState.realtimePushEnabled) {
      final key = '${session.serverUrl}|${session.token}';
      if (_lastRunningKey != key) {
        _lastRunningKey = key;
        unawaited(
          nativeBridge.startPushService(
            serverUrl: session.serverUrl,
            token: session.token,
          ),
        );
      }
    } else if (_lastRunningKey != null) {
      _lastRunningKey = null;
      unawaited(nativeBridge.stopPushService(clearCredentials: false));
    }
  }

  Future<int> syncAlarmsSafely() async {
    if (!authState.isAuthenticated) return 0;
    try {
      return await alarmMirror.syncNow();
    } catch (_) {
      return 0;
    }
  }

  void dispose() {
    authState.removeListener(_syncState);
    settingsState.removeListener(_syncState);
  }
}
