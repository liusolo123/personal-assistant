import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import 'common/app_theme.dart';
import 'common/router.dart';
import 'states/auth_state.dart';
import 'states/chat_state.dart';
import 'states/directory_state.dart';
import 'states/settings_state.dart';

class PersonalAssistantApp extends StatefulWidget {
  const PersonalAssistantApp({
    super.key,
    required this.authState,
    required this.settingsState,
    required this.directoryState,
    required this.chatState,
  });

  final AuthState authState;
  final SettingsState settingsState;
  final DirectoryState directoryState;
  final ChatState chatState;

  @override
  State<PersonalAssistantApp> createState() => _PersonalAssistantAppState();
}

class _PersonalAssistantAppState extends State<PersonalAssistantApp> {
  late final GoRouter _router;

  @override
  void initState() {
    super.initState();
    _router = createRouter(widget.authState);
  }

  @override
  void dispose() {
    _router.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return MultiProvider(
      providers: [
        ChangeNotifierProvider<AuthState>.value(value: widget.authState),
        ChangeNotifierProvider<SettingsState>.value(
          value: widget.settingsState,
        ),
        ChangeNotifierProvider<DirectoryState>.value(
          value: widget.directoryState,
        ),
        ChangeNotifierProvider<ChatState>.value(value: widget.chatState),
      ],
      child: Consumer<SettingsState>(
        builder: (context, settings, _) {
          return MaterialApp.router(
            title: '个人助理',
            debugShowCheckedModeBanner: false,
            theme: AppTheme.light(),
            darkTheme: AppTheme.dark(),
            themeMode: settings.themeMode,
            routerConfig: _router,
          );
        },
      ),
    );
  }
}
