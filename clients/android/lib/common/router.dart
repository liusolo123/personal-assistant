import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../routes/assistant_panel_page.dart';
import '../routes/chat_page.dart';
import '../routes/github_page.dart';
import '../routes/image_preview_page.dart';
import '../routes/login_page.dart';
import '../routes/memory_doc_page.dart';
import '../routes/persona_page.dart';
import '../routes/settings_page.dart';
import '../routes/voice_call_page.dart';
import '../states/auth_state.dart';
import 'app_config.dart';

Page<void> _slidePage(GoRouterState state, Widget child) {
  return CustomTransitionPage<void>(
    key: state.pageKey,
    transitionDuration: const Duration(milliseconds: 260),
    reverseTransitionDuration: const Duration(milliseconds: 220),
    transitionsBuilder: (context, animation, secondaryAnimation, child) {
      final position = animation.drive(
        Tween<Offset>(
          begin: const Offset(1, 0),
          end: Offset.zero,
        ).chain(CurveTween(curve: Curves.easeOutCubic)),
      );
      return SlideTransition(position: position, child: child);
    },
    child: child,
  );
}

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
        path: '/voice/:threadId',
        builder: (context, state) {
          final threadId =
              state.pathParameters['threadId'] ?? AppConfig.mainThreadId;
          return VoiceCallPage(threadId: threadId);
        },
      ),
      GoRoute(
        path: '/settings',
        builder: (context, state) => const SettingsPage(),
      ),
      GoRoute(
        path: '/github',
        pageBuilder: (context, state) {
          return _slidePage(state, const GitHubPage());
        },
      ),
      GoRoute(
        path: '/panel/:threadId',
        pageBuilder: (context, state) {
          final threadId =
              state.pathParameters['threadId'] ?? AppConfig.mainThreadId;
          return _slidePage(state, AssistantPanelPage(threadId: threadId));
        },
      ),
      GoRoute(
        path: '/persona',
        pageBuilder: (context, state) {
          return _slidePage(state, const PersonaPage());
        },
      ),
      GoRoute(
        path: '/memory-doc',
        pageBuilder: (context, state) {
          return _slidePage(state, const MemoryDocPage());
        },
      ),
      GoRoute(
        path: '/image-preview',
        builder: (context, state) {
          final args = state.extra is ImagePreviewArgs
              ? state.extra! as ImagePreviewArgs
              : const ImagePreviewArgs(title: '图片预览');
          return ImagePreviewPage(args: args);
        },
      ),
    ],
  );
}
