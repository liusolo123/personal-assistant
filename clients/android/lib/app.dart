import 'package:material_ui/material_ui.dart';
import 'package:go_router/go_router.dart';
import 'package:provider/provider.dart';

import 'common/app_theme.dart';
import 'common/router.dart';
import 'states/auth_state.dart';
import 'states/settings_state.dart';

class PersonalAssistantApp extends StatefulWidget {
  const PersonalAssistantApp({
    super.key,
    required this.authState,
    required this.settingsState,
  });

  final AuthState authState;
  final SettingsState settingsState;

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
        ChangeNotifierProvider<SettingsState>.value(value: widget.settingsState),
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
