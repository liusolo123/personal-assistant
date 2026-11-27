import 'package:material_ui/material_ui.dart';

import 'app.dart';
import 'common/secure_store.dart';
import 'states/auth_state.dart';
import 'states/settings_state.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();

  final authState = AuthState(store: FlutterSecureStore());
  final settingsState = SettingsState();

  await Future.wait([
    authState.restore(),
    settingsState.restore(),
  ]);

  runApp(
    PersonalAssistantApp(
      authState: authState,
      settingsState: settingsState,
    ),
  );
}
