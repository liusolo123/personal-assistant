import 'package:material_ui/material_ui.dart';

import 'app.dart';
import 'common/cache_db.dart';
import 'common/secure_store.dart';
import 'states/auth_state.dart';
import 'states/chat_state.dart';
import 'states/directory_state.dart';
import 'states/settings_state.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();

  final authState = AuthState(store: FlutterSecureStore());
  final settingsState = SettingsState();
  final cacheStore = SqliteCacheStore();

  await Future.wait([
    authState.restore(),
    settingsState.restore(),
  ]);

  final directoryState = DirectoryState(
    authState: authState,
    cache: cacheStore,
  );
  final chatState = ChatState(
    authState: authState,
    cache: cacheStore,
  );

  runApp(
    PersonalAssistantApp(
      authState: authState,
      settingsState: settingsState,
      directoryState: directoryState,
      chatState: chatState,
    ),
  );
}
