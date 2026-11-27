import 'dart:async';

import 'package:material_ui/material_ui.dart';

import 'app.dart';
import 'common/cache_db.dart';
import 'common/native_bridge.dart';
import 'common/push_service.dart';
import 'common/secure_store.dart';
import 'states/auth_state.dart';
import 'states/chat_state.dart';
import 'states/directory_state.dart';
import 'states/settings_state.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();

  const nativeBridge = NativeBridge();
  final authState = AuthState(store: FlutterSecureStore());
  final settingsState = SettingsState();
  final cacheStore = SqliteCacheStore();

  await Future.wait([
    authState.restore(),
    settingsState.restore(),
  ]);

  final pushCoordinator = PushServiceCoordinator(
    authState: authState,
    settingsState: settingsState,
    nativeBridge: nativeBridge,
  );

  final directoryState = DirectoryState(
    authState: authState,
    cache: cacheStore,
    onTasksChanged: () {
      unawaited(pushCoordinator.syncAlarmsSafely());
    },
  );
  final chatState = ChatState(
    authState: authState,
    cache: cacheStore,
    nativeBridge: nativeBridge,
  );

  if (authState.isAuthenticated) {
    unawaited(pushCoordinator.syncAlarmsSafely());
  }

  runApp(
    PersonalAssistantApp(
      authState: authState,
      settingsState: settingsState,
      directoryState: directoryState,
      chatState: chatState,
      pushCoordinator: pushCoordinator,
      nativeBridge: nativeBridge,
    ),
  );
}
