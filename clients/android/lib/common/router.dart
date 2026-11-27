import 'package:go_router/go_router.dart';

import '../routes/chat_page.dart';
import '../routes/login_page.dart';
import '../routes/settings_page.dart';
import '../states/auth_state.dart';
import 'app_config.dart';

GoRouter createRouter(AuthState authState) {
  return GoRouter(
    initialLocation: '/chat/${AppConfig.mainThreadId}',
    refreshListenable: authState,
    redirect: (context, state) {
      final loggedIn = authState.isAuthenticated;
      final location = state.matchedLocation;
      final isLoggingIn = location == '/login';

      if (!loggedIn) {
        return isLoggingIn ? null : '/login';
      }
      if (isLoggingIn || location == '/') {
        return '/chat/${AppConfig.mainThreadId}';
      }
      return null;
    },
    routes: [
      GoRoute(
        path: '/login',
        builder: (context, state) => const LoginPage(),
      ),
      GoRoute(
        path: '/chat/:threadId',
        builder: (context, state) {
          final threadId =
              state.pathParameters['threadId'] ?? AppConfig.mainThreadId;
          return ChatPage(threadId: threadId);
        },
      ),
      GoRoute(
        path: '/settings',
        builder: (context, state) => const SettingsPage(),
      ),
    ],
  );
}
