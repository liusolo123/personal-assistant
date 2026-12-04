import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:assistant/app.dart';
import 'package:assistant/common/cache_db.dart';
import 'package:assistant/common/secure_store.dart';
import 'package:assistant/models/auth_session.dart';
import 'package:assistant/states/auth_state.dart';
import 'package:assistant/states/chat_state.dart';
import 'package:assistant/states/directory_state.dart';
import 'package:assistant/states/settings_state.dart';
import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _InMemorySecureStore implements SecureStore {
  AuthSession? _session;

  @override
  Future<void> clearSession() async {
    _session = null;
  }

  @override
  Future<String?> readServerUrl() async => _session?.serverUrl;

  @override
  Future<AuthSession?> readSession() async => _session;

  @override
  Future<void> writeServerUrl(String serverUrl) async {}

  @override
  Future<void> writeSession(AuthSession session) async {
    _session = session;
  }
}

typedef _FakeHandler = Future<ResponseBody> Function(RequestOptions options);

class _FakeAdapter implements HttpClientAdapter {
  _FakeAdapter(this.handler);

  final _FakeHandler handler;
  final List<RequestOptions> requests = [];

  @override
  void close({bool force = false}) {}

  @override
  Future<ResponseBody> fetch(
    RequestOptions options,
    Stream<Uint8List>? requestStream,
    Future<void>? cancelFuture,
  ) async {
    requests.add(options);
    return handler(options);
  }
}

ResponseBody _json(Object body, {int statusCode = 200}) {
  return ResponseBody.fromString(
    jsonEncode(body),
    statusCode,
    headers: {
      Headers.contentTypeHeader: ['application/json; charset=utf-8'],
    },
  );
}

const _token = 'github_settings_token_123456789012345678901';
const _validToken = 'github_pat_valid_settings_1234567890';
const _replacementToken = 'github_pat_replacement_settings_0987654321';
const _invalidToken = 'github_pat_invalid_settings_1111111111';
final _expiresAt = DateTime.utc(2027, 6, 15, 12).millisecondsSinceEpoch;

class _Harness {
  _Harness({required this.adapter, required this.setFailTest});

  final _FakeAdapter adapter;
  final void Function(bool) setFailTest;
  Completer<void>? saveGate;
  bool failNextSave = false;

  List<String> get savedTokens => adapter.requests
      .where(
        (request) =>
            request.method == 'PUT' && request.path == '/api/client/v1/github',
      )
      .map((request) => (request.data as Map)['token'] as String)
      .toList(growable: false);
}

Future<_Harness> _pumpApp(WidgetTester tester) async {
  tester.view.physicalSize = const Size(1100, 2600);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);

  var configured = false;
  var failTest = false;

  late final _Harness harness;
  harness = _Harness(
    setFailTest: (value) {
      failTest = value;
    },
    adapter: _FakeAdapter((options) async {
      final path = options.path;
      if (path == '/api/client/v1/github') {
        if (options.method == 'PUT') {
          final gate = harness.saveGate;
          if (gate != null) await gate.future;
          final body = options.data as Map;
          final token = body['token'] as String;
          if (harness.failNextSave || token == _invalidToken) {
            return _json({
              'error': {
                'code': 'invalid_token',
                'message': 'GitHub 访问令牌无效或已过期，请在 Android 设置页检查或更新 PAT。',
              },
            }, statusCode: 401);
          }
          configured = true;
          return _json({
            'configured': true,
            'updatedAt': DateTime.utc(2026, 6, 10).millisecondsSinceEpoch,
            'tokenExpiresAt': _expiresAt,
            'repositories': _repositories,
          });
        }
        if (options.method == 'DELETE') {
          configured = false;
          return _json({'configured': false, 'updatedAt': null});
        }
        return _json({
          'configured': configured,
          'updatedAt': configured
              ? DateTime.utc(2026, 6, 10).millisecondsSinceEpoch
              : null,
        });
      }
      if (path == '/api/client/v1/github/test' && options.method == 'POST') {
        if (failTest) {
          return _json({
            'ok': false,
            'checkedAt': DateTime.utc(2026, 6, 11).millisecondsSinceEpoch,
            'tokenExpiresAt': null,
            'repositories': const [],
            'error': {
              'code': 'rate_limited',
              'message': 'GitHub 接口触发速率限制，请稍后再试。',
            },
          }, statusCode: 502);
        }
        return _json({
          'ok': true,
          'checkedAt': DateTime.utc(2026, 6, 11).millisecondsSinceEpoch,
          'tokenExpiresAt': _expiresAt,
          'repositories': configured ? _repositories : const [],
          'error': null,
        });
      }
      if (path == '/api/client/devices') {
        return _json({'devices': const []});
      }
      if (path == '/api/client/v1/threads') {
        return _json([
          {'id': 'main', 'title': '主会话', 'state': 'active'},
        ]);
      }
      if (path == '/api/client/v1/models') {
        return _json({
          'defaultModelKey': 'opencode-go/deepseek-v4.1-flash',
          'models': [
            {
              'modelKey': 'opencode-go/deepseek-v4.1-flash',
              'displayName': 'DeepSeek Flash',
              'supportsImages': false,
              'reasoning': false,
              'supportedThinkingLevels': ['off'],
              'defaultThinkingLevel': 'off',
              'isDefault': true,
            },
          ],
        });
      }
      if (path == '/api/client/v1/notifications') {
        return _json({'unreadTotal': 0, 'byThread': {}});
      }
      if (path == '/api/client/v1/main') {
        return _json({
          'requests': const [],
          'hasMore': false,
          'oldestSeq': null,
        });
      }
      if (path == '/api/client/v1/voice/status') {
        return _json({'error': 'not found'}, statusCode: 404);
      }
      return _json({'error': 'not found'}, statusCode: 404);
    }),
  );
  final dio = Dio()..httpClientAdapter = harness.adapter;
  final store = _InMemorySecureStore();
  await store.writeSession(
    const AuthSession(
      serverUrl: 'https://chat.liusolo.top',
      token: _token,
      username: 'assistant',
      deviceId: '11111111-1111-4111-8111-111111111111',
      deviceName: 'Xiaomi 13',
    ),
  );
  final cache = InMemoryCacheStore();
  final authState = AuthState(store: store, dio: dio);
  final settingsState = SettingsState();
  await Future.wait([authState.restore(), settingsState.restore()]);
  final directoryState = DirectoryState(
    authState: authState,
    cache: cache,
    enableSse: false,
  );
  final chatState = ChatState(
    authState: authState,
    cache: cache,
    enableSse: false,
  );

  await tester.pumpWidget(
    PersonalAssistantApp(
      authState: authState,
      settingsState: settingsState,
      directoryState: directoryState,
      chatState: chatState,
    ),
  );
  await tester.pumpAndSettle();
  return harness;
}

const _repositories = [
  {
    'fullName': 'octo/hello',
    'defaultBranch': 'main',
    'private': false,
    'updatedAt': 1767225600000,
  },
  {
    'fullName': 'octo/secret',
    'defaultBranch': 'trunk',
    'private': true,
    'updatedAt': 1767225600000,
  },
];

Future<void> _openGitHub(WidgetTester tester) async {
  await tester.tap(find.byKey(const Key('open_drawer_button')));
  await tester.pumpAndSettle();
  await tester.tap(find.byKey(const Key('drawer_settings_button')));
  await tester.pumpAndSettle();
  await tester.tap(find.byKey(const Key('settings_github_entry')));
  await tester.pumpAndSettle();
}

String _statusText(WidgetTester tester) {
  final widget = tester.widget<Text>(
    find.byKey(const Key('github_status_text')),
  );
  return widget.data ?? '';
}

Finder _visibleToken(String token) {
  return find.byWidgetPredicate(
    (widget) => widget is Text && (widget.data?.contains(token) ?? false),
  );
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
  });

  testWidgets(
    'manages GitHub token, connection, replacement, and clearing without exposing the secret',
    (tester) async {
      final harness = await _pumpApp(tester);
      await _openGitHub(tester);
      expect(_statusText(tester), '未配置');
      expect(find.textContaining('Contents: Read-only'), findsOneWidget);
      expect(
        tester
            .widget<TextField>(find.byKey(const Key('github_token_field')))
            .obscureText,
        isTrue,
      );

      // Invalid token shows the server reason and stays unconfigured.
      await tester.enterText(
        find.byKey(const Key('github_token_field')),
        _invalidToken,
      );
      await tester.tap(find.byKey(const Key('github_save_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('github_error_banner')), findsOneWidget);
      expect(find.textContaining('令牌无效'), findsOneWidget);
      expect(_statusText(tester), '未配置');
      expect(_visibleToken(_invalidToken), findsNothing);

      // Saving shows a loading state while the request is in flight.
      harness.saveGate = Completer<void>();
      await tester.enterText(
        find.byKey(const Key('github_token_field')),
        _validToken,
      );
      await tester.tap(find.byKey(const Key('github_save_button')));
      await tester.pump();
      expect(
        find.descendant(
          of: find.byKey(const Key('github_save_button')),
          matching: find.byType(CircularProgressIndicator),
        ),
        findsOneWidget,
      );
      harness.saveGate!.complete();
      harness.saveGate = null;
      await tester.pumpAndSettle();

      expect(_statusText(tester), '已连接');
      expect(find.text('octo/hello'), findsOneWidget);
      expect(find.text('octo/secret'), findsOneWidget);
      expect(find.textContaining('默认分支 main'), findsOneWidget);
      expect(find.textContaining('私有'), findsOneWidget);
      expect(find.textContaining('2027/06/15'), findsWidgets);
      expect(_visibleToken(_validToken), findsNothing);
      expect(harness.savedTokens.last, _validToken);

      // A failed connection test keeps the existing repository list visible.
      harness.setFailTest(true);
      await tester.tap(find.byKey(const Key('github_test_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('github_error_banner')), findsOneWidget);
      expect(find.textContaining('速率限制'), findsOneWidget);
      expect(find.text('octo/hello'), findsOneWidget);
      harness.setFailTest(false);
      await tester.tap(find.byKey(const Key('github_test_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('github_error_banner')), findsNothing);

      // Replacement starts empty, and a failed replacement keeps the old state.
      await tester.tap(find.byKey(const Key('github_replace_button')));
      await tester.pumpAndSettle();
      expect(
        tester
            .widget<TextField>(find.byKey(const Key('github_token_field')))
            .controller
            ?.text,
        isEmpty,
      );
      harness.failNextSave = true;
      await tester.enterText(
        find.byKey(const Key('github_token_field')),
        _invalidToken,
      );
      await tester.tap(find.byKey(const Key('github_save_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('github_error_banner')), findsOneWidget);
      expect(find.text('octo/hello'), findsOneWidget);
      harness.failNextSave = false;

      await tester.enterText(
        find.byKey(const Key('github_token_field')),
        _replacementToken,
      );
      await tester.tap(find.byKey(const Key('github_save_button')));
      await tester.pumpAndSettle();
      expect(_statusText(tester), '已连接');
      expect(harness.savedTokens.last, _replacementToken);
      expect(_visibleToken(_replacementToken), findsNothing);

      // Clearing asks for confirmation, then returns to the unconfigured state.
      await tester.tap(find.byKey(const Key('github_clear_button')));
      await tester.pumpAndSettle();
      expect(find.text('确认清除'), findsOneWidget);
      await tester.tap(find.byKey(const Key('github_clear_confirm_button')));
      await tester.pumpAndSettle();
      expect(_statusText(tester), '未配置');
      expect(find.text('octo/hello'), findsNothing);

      // Back on settings, the entry reflects the cleared state.
      await tester.tap(find.byKey(const Key('github_back_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('settings_github_entry')), findsOneWidget);
      expect(find.textContaining('未配置'), findsWidgets);
    },
  );
}
