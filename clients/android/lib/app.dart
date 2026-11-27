import 'dart:async';

import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import 'common/app_theme.dart';
import 'common/native_bridge.dart';
import 'common/push_service.dart';
import 'common/router.dart';
import 'states/auth_state.dart';
import 'states/chat_state.dart';
import 'states/directory_state.dart';
import 'states/settings_state.dart';
import 'states/voice_call_state.dart';

class PersonalAssistantApp extends StatefulWidget {
  const PersonalAssistantApp({
    super.key,
    required this.authState,
    required this.settingsState,
    required this.directoryState,
    required this.chatState,
    this.voiceCallState,
    this.pushCoordinator,
    this.nativeBridge = const NativeBridge(),
  });

  final AuthState authState;
  final SettingsState settingsState;
  final DirectoryState directoryState;
  final ChatState chatState;
  final VoiceCallState? voiceCallState;
  final PushServiceCoordinator? pushCoordinator;
  final NativeBridge nativeBridge;

  @override
  State<PersonalAssistantApp> createState() => _PersonalAssistantAppState();
}

class _PersonalAssistantAppState extends State<PersonalAssistantApp> {
  late final GoRouter _router;
  late final VoiceCallState _voiceCallState;
  late final bool _ownsVoiceCallState;
  StreamSubscription<String>? _notificationSub;

  @override
  void initState() {
    super.initState();
    _ownsVoiceCallState = widget.voiceCallState == null;
    _voiceCallState =
        widget.voiceCallState ?? VoiceCallState(authState: widget.authState);
    _router = createRouter(widget.authState);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _initNotificationDeepLinks();
    });
  }

  void _initNotificationDeepLinks() {
    unawaited(
      widget.nativeBridge.consumeInitialNotificationThread().then((threadId) {
        if (threadId != null && mounted && widget.authState.isAuthenticated) {
          _router.go('/chat/$threadId');
        }
      }),
    );
    _notificationSub =
        widget.nativeBridge.notificationThreadStream().listen((threadId) {
      if (mounted && widget.authState.isAuthenticated) {
        _router.go('/chat/$threadId');
      }
    });
  }

  @override
  void dispose() {
    unawaited(_notificationSub?.cancel());
    if (_ownsVoiceCallState) {
      _voiceCallState.dispose();
    }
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
        ChangeNotifierProvider<VoiceCallState>.value(value: _voiceCallState),
        Provider<PushServiceCoordinator?>.value(value: widget.pushCoordinator),
        Provider<NativeBridge>.value(value: widget.nativeBridge),
      ],
      child: Consumer<SettingsState>(
        builder: (context, settings, _) {
          return MaterialApp.router(
            title: 'Clio',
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
