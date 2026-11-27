import 'dart:convert';
import 'dart:typed_data';

import 'package:assistant/app.dart';
import 'package:assistant/common/app_config.dart';
import 'package:assistant/common/secure_store.dart';
import 'package:assistant/models/auth_session.dart';
import 'package:assistant/states/auth_state.dart';
import 'package:assistant/states/settings_state.dart';
import 'package:dio/dio.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

class InMemorySecureStore implements SecureStore {
  AuthSession? _session;
  String? _serverUrl;

  @override
  Future<void> clearSession() async {
    _session = null;
  }

  @override
  Future<String?> readServerUrl() async => _serverUrl;

  @override
  Future<AuthSession?> readSession() async => _session;

  @override
  Future<void> writeServerUrl(String serverUrl) async {
    _serverUrl = serverUrl;
  }

  @override
  Future<void> writeSession(AuthSession session) async {
    _session = session;
    _serverUrl = session.serverUrl;
  }
}

typedef FakeHandler = ResponseBody Function(RequestOptions options);

class FakeHttpClientAdapter implements HttpClientAdapter {
  FakeHttpClientAdapter(this.handler);

  final FakeHandler handler;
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

ResponseBody _jsonResponse(
  Object body, {
  int statusCode = 200,
  Map<String, List<String>>? headers,
}) {
  return ResponseBody.fromString(
    jsonEncode(body),
    statusCode,
    headers: {
      Headers.contentTypeHeader: ['application/json; charset=utf-8'],
      ...?headers,
    },
  );
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
  });

  group('AppConfig', () {
    test('normalizes trailing slashes and validates scheme', () {
      expect(
        AppConfig.normalizeServerUrl(' https://chat.liusolo.top/// '),
        'https://chat.liusolo.top',
      );
      expect(AppConfig.validateServerUrl('https://chat.liusolo.top'), isNull);
      expect(AppConfig.validateServerUrl('http://127.0.0.1:8080'), isNull);
      expect(AppConfig.validateServerUrl('ftp://example.com'), isNotNull);
      expect(AppConfig.validateServerUrl(''), isNotNull);
    });
  });

  group('Module 01 Auth & Device Management Flow', () {
    testWidgets('logs in, verifies session, revokes device, and logs out',
        (tester) async {
      const validToken = 'token_1234567890123456789012345678901234567';
      var devices = <Map<String, dynamic>>[
        {
          'id': '11111111-1111-4111-8111-111111111111',
          'deviceName': 'Xiaomi 13',
          'platform': 'android',
          'createdAt': 1764200000000,
          'lastSeenAt': 1764203600000,
          'current': true,
        },
        {
          'id': '22222222-2222-4222-8222-222222222222',
          'deviceName': 'MacBook Pro',
          'platform': 'macos',
          'createdAt': 1764100000000,
          'lastSeenAt': 1764150000000,
          'current': false,
        },
      ];

      final adapter = FakeHttpClientAdapter((options) {
        if (options.method == 'POST' &&
            options.path.endsWith('/api/client/login')) {
          final body = options.data as Map<String, dynamic>;
          if (body['password'] != 'secret') {
            return _jsonResponse({'error': '账号或密码不正确。'}, statusCode: 401);
          }
          return _jsonResponse(
            {
              'token': validToken,
              'username': body['username'],
              'device': {
                'id': '11111111-1111-4111-8111-111111111111',
                'deviceName': body['deviceName'],
                'platform': body['platform'],
                'createdAt': 1764200000000,
                'lastSeenAt': 1764203600000,
              },
            },
            statusCode: 201,
          );
        }
        if (options.headers['Authorization'] != 'Bearer $validToken') {
          return _jsonResponse({'error': '设备未登录或令牌已失效。'}, statusCode: 401);
        }
        if (options.method == 'GET' && options.path == '/api/client/v1/session') {
          return _jsonResponse({
            'username': 'assistant',
            'isAdmin': false,
            'deviceId': '11111111-1111-4111-8111-111111111111',
          });
        }
        if (options.method == 'GET' && options.path == '/api/client/devices') {
          return _jsonResponse({'devices': devices});
        }
        if (options.method == 'DELETE' &&
            options.path ==
                '/api/client/devices/22222222-2222-4222-8222-222222222222') {
          devices = devices
              .where((d) => d['id'] != '22222222-2222-4222-8222-222222222222')
              .toList();
          return _jsonResponse({
            'id': '22222222-2222-4222-8222-222222222222',
            'revoked': true,
          });
        }
        if (options.method == 'POST' && options.path == '/api/client/logout') {
          return ResponseBody.fromString('', 204);
        }
        return _jsonResponse({'error': 'not found'}, statusCode: 404);
      });

      final dio = Dio()..httpClientAdapter = adapter;
      final store = InMemorySecureStore();
      final authState = AuthState(store: store, dio: dio);
      final settingsState = SettingsState();
      await Future.wait([authState.restore(), settingsState.restore()]);

      await tester.pumpWidget(
        PersonalAssistantApp(
          authState: authState,
          settingsState: settingsState,
        ),
      );
      await tester.pumpAndSettle();

      // Starts on /login with default server URL.
      expect(find.text('个人助理'), findsOneWidget);
      expect(find.textContaining('https://chat.liusolo.top'), findsOneWidget);

      // Wrong password stays on login and shows error.
      await tester.enterText(find.byKey(const Key('login_username')), 'assistant');
      await tester.enterText(find.byKey(const Key('login_password')), 'wrong');
      await tester.enterText(
          find.byKey(const Key('login_device_name')), 'Xiaomi 13');
      await tester.tap(find.byKey(const Key('login_submit')));
      await tester.pumpAndSettle();
      expect(find.text('账号或密码不正确。'), findsOneWidget);

      // Correct password logs in, persists session, and verifies /api/client/v1/session.
      await tester.enterText(find.byKey(const Key('login_password')), 'secret');
      await tester.tap(find.byKey(const Key('login_submit')));
      await tester.pumpAndSettle();

      expect(find.text('主会话'), findsOneWidget);
      expect(find.textContaining('已通过 /api/client/v1/session 校验'), findsOneWidget);
      expect((await store.readSession())?.token, validToken);

      // Open Settings page, inspect devices, switch theme, revoke other device.
      await tester.tap(find.byKey(const Key('open_settings_button')));
      await tester.pumpAndSettle();

      expect(find.text('设置'), findsOneWidget);
      expect(find.text('Xiaomi 13'), findsWidgets);
      expect(find.text('当前设备'), findsWidgets);
      expect(find.text('MacBook Pro'), findsOneWidget);

      // Switch theme to dark.
      await tester.tap(find.text('深色'));
      await tester.pumpAndSettle();
      expect(settingsState.themeMode, ThemeMode.dark);

      // Revoke MacBook Pro.
      await tester.tap(find.text('吊销'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('确认吊销'));
      await tester.pumpAndSettle();

      expect(find.text('MacBook Pro'), findsNothing);

      // Let SnackBar dismiss before tapping the bottom logout button.
      await tester.pump(const Duration(seconds: 5));
      await tester.pumpAndSettle();

      // Logout returns to /login and clears secure store.
      await tester.scrollUntilVisible(
        find.byKey(const Key('logout_button')),
        200,
        scrollable: find.byType(Scrollable).first,
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('logout_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('退出登录').last);
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('login_submit')), findsOneWidget);
      expect(await store.readSession(), isNull);
    });

    testWidgets('restores persisted session on cold start and redirects on 401',
        (tester) async {
      final store = InMemorySecureStore();
      await store.writeSession(
        const AuthSession(
          serverUrl: 'https://chat.liusolo.top',
          token: 'revoked_token_12345678901234567890123456789',
          username: 'lxy',
          deviceId: '33333333-3333-4333-8333-333333333333',
          deviceName: 'Xiaomi 13',
        ),
      );

      final adapter = FakeHttpClientAdapter((options) {
        return _jsonResponse({'error': '设备未登录或令牌已失效。'}, statusCode: 401);
      });
      final dio = Dio()..httpClientAdapter = adapter;
      final authState = AuthState(store: store, dio: dio);
      final settingsState = SettingsState();
      await Future.wait([authState.restore(), settingsState.restore()]);

      expect(authState.isAuthenticated, isTrue);

      await tester.pumpWidget(
        PersonalAssistantApp(
          authState: authState,
          settingsState: settingsState,
        ),
      );
      await tester.pumpAndSettle();

      // ChatPage triggers /api/client/v1/session -> 401 -> global interceptor logs out & redirects to /login.
      expect(find.byKey(const Key('login_submit')), findsOneWidget);
      expect(find.text('当前设备登录已失效，请重新登录。'), findsOneWidget);
      expect(await store.readSession(), isNull);
    });
  });
}
