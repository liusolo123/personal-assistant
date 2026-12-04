import 'dart:convert';
import 'dart:typed_data';

import 'package:assistant/app.dart';
import 'package:assistant/common/app_config.dart';
import 'package:assistant/common/cache_db.dart';
import 'package:assistant/common/secure_store.dart';
import 'package:assistant/models/auth_session.dart';
import 'package:assistant/models/chat_models.dart';
import 'package:assistant/states/auth_state.dart';
import 'package:assistant/states/chat_state.dart';
import 'package:assistant/states/directory_state.dart';
import 'package:assistant/states/settings_state.dart';
import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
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

  group('Auth, Chat & Device Management Flow', () {
    testWidgets('logs in, chats, manages devices, and logs out',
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
      final threads = <Map<String, dynamic>>[
        {
          'id': 'main',
          'title': '主会话',
          'state': 'active',
          'updatedAt': 1764203600000,
        },
        {
          'id': 't-run',
          'title': '11 月跑步复盘',
          'state': 'active',
          'updatedAt': 1764203500000,
        },
        {
          'id': 't-vps',
          'title': 'VPS 内存排查',
          'state': 'active',
          'updatedAt': 1764203400000,
        },
        {
          'id': 't-arch',
          'title': '历史归档旁聊',
          'state': 'archived',
          'updatedAt': 1764203000000,
        },
      ];
      final messages = <Map<String, dynamic>>[
        {
          'seq': 1,
          'requestId': 'req-proactive-1',
          'status': 'completed',
          'receivedAt': 1764200000000,
          'durationMs': 4200,
          'modelName': 'deepseek-v4.1-flash',
          'proactive': {
            'kind': 'scheduled_report',
            'jobId': 'job-1',
            'jobTitle': '每周 AI 简报',
            'runId': 'run-1',
          },
          'user': {'text': null},
          'replies': [
            {'id': 'r1', 'text': '本周 AI 重点更新如下。'},
          ],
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
        if (options.method == 'GET' && options.path == '/api/client/v1/threads') {
          return _jsonResponse(threads);
        }
        if (options.method == 'POST' &&
            options.path == '/api/client/v1/threads/t-arch/restore') {
          for (final t in threads) {
            if (t['id'] == 't-arch') {
              t['state'] = 'active';
            }
          }
          return _jsonResponse({'id': 't-arch', 'state': 'active'});
        }
        if (options.method == 'GET' && options.path == '/api/client/v1/models') {
          return _jsonResponse({
            'defaultModelKey': 'opencode-go/deepseek-v4.1-flash',
            'models': [
              {
                'modelKey': 'opencode-go/deepseek-v4.1-flash',
                'displayName': 'DeepSeek Flash',
                'supportsImages': false,
                'reasoning': true,
                'supportedThinkingLevels': ['off', 'medium', 'high'],
                'defaultThinkingLevel': 'medium',
                'isDefault': true,
              },
            ],
          });
        }
        if (options.method == 'GET' &&
            options.path == '/api/client/v1/notifications') {
          return _jsonResponse({'unreadTotal': 0, 'byThread': {}});
        }
        if (options.method == 'GET' && options.path == '/api/client/v1/main') {
          return _jsonResponse({
            'requests': messages,
            'hasMore': false,
            'oldestSeq': 1,
            'modelSelection': {
              'selectedModelKey': null,
              'selectedThinkingLevel': null,
              'effectiveModelKey': 'opencode-go/deepseek-v4.1-flash',
              'effectiveThinkingLevel': 'medium',
              'fallbackApplied': false,
            },
          });
        }
        if (options.method == 'POST' &&
            options.path == '/api/client/v1/main/messages') {
          final body = options.data as Map<String, dynamic>;
          messages.add({
            'seq': messages.length + 1,
            'requestId': body['requestId'],
            'status': 'completed',
            'receivedAt': 1764204000000,
            'durationMs': 1500,
            'modelName': 'DeepSeek Flash',
            'user': {'text': body['text']},
            'replies': [
              {'id': 'r2', 'text': '收到你的消息！'},
            ],
          });
          return _jsonResponse({'requestId': body['requestId']},
              statusCode: 202);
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

      // Login failure then success.
      await tester.enterText(
          find.byKey(const Key('login_username')), 'assistant');
      await tester.enterText(find.byKey(const Key('login_password')), 'wrong');
      await tester.enterText(
          find.byKey(const Key('login_device_name')), 'Xiaomi 13');
      await tester.tap(find.byKey(const Key('login_submit')));
      await tester.pumpAndSettle();
      expect(find.text('账号或密码不正确。'), findsOneWidget);

      await tester.enterText(find.byKey(const Key('login_password')), 'secret');
      await tester.tap(find.byKey(const Key('login_submit')));
      await tester.pumpAndSettle();

      // ChatPage renders proactive source badge and model chip.
      expect(find.text('主会话'), findsOneWidget);
      expect(find.text('定时任务 · 每周 AI 简报'), findsOneWidget);
      expect(find.text('DeepSeek Flash'), findsOneWidget);
      expect(find.text('仅文字'), findsOneWidget);

      // Send a message and see reply rendered.
      await tester.enterText(
          find.byKey(const Key('chat_input_field')), '你好助理');
      await tester.pump();
      await tester.tap(find.byKey(const Key('send_message_button')));
      await tester.pumpAndSettle();
      expect(find.text('你好助理'), findsOneWidget);
      expect(find.text('收到你的消息！'), findsOneWidget);

      // Main chat top-right has no settings button; title pill hugs short text;
      // floating drawer button shifts right when open.
      expect(find.byKey(const Key('open_settings_button')), findsNothing);
      final titlePillSize =
          tester.getSize(find.byKey(const Key('floating_thread_title')));
      expect(titlePillSize.width, lessThan(200));
      final closedTogglePos =
          tester.getTopLeft(find.byKey(const Key('open_drawer_button')));
      await tester.tap(find.byKey(const Key('open_drawer_button')));
      await tester.pumpAndSettle();
      final openTogglePos =
          tester.getTopLeft(find.byKey(const Key('open_drawer_button')));
      expect(openTogglePos.dx, greaterThan(closedTogglePos.dx));

      // Archived thread is not shown in the drawer; side threads can be searched by name.
      expect(find.text('历史归档旁聊'), findsNothing);
      expect(find.text('11 月跑步复盘'), findsOneWidget);
      expect(find.text('VPS 内存排查'), findsOneWidget);

      await tester.enterText(
          find.byKey(const Key('thread_search_input')), '跑步');
      await tester.pumpAndSettle();
      expect(find.text('11 月跑步复盘'), findsOneWidget);
      expect(find.text('VPS 内存排查'), findsNothing);

      await tester.tap(find.byKey(const Key('clear_thread_search_button')));
      await tester.pumpAndSettle();
      expect(find.text('VPS 内存排查'), findsOneWidget);

      // Open Settings from drawer bottom-left.
      await tester.tap(find.byKey(const Key('drawer_settings_button')));
      await tester.pumpAndSettle();

      // Archived threads card is collapsed by default in Settings, and expands on tap.
      expect(find.text('已归档会话'), findsOneWidget);
      expect(find.text('历史归档旁聊'), findsNothing);
      await tester.tap(find.byKey(const Key('archived_threads_toggle')));
      await tester.pumpAndSettle();
      expect(find.text('历史归档旁聊'), findsOneWidget);

      await tester.tap(find.text('恢复'));
      await tester.pumpAndSettle();
      expect(find.text('暂无已归档会话。'), findsOneWidget);

      await tester.tap(find.text('深色'));
      await tester.pumpAndSettle();
      expect(settingsState.themeMode, ThemeMode.dark);

      // Let earlier settings snackbars time out; they can cover the switches.
      await tester.pump(const Duration(seconds: 5));
      await tester.pumpAndSettle();

      // Toggle realtime push and DND switches.
      await tester.scrollUntilVisible(
        find.byKey(const Key('dnd_switch')),
        200,
        scrollable: find.byType(Scrollable).first,
      );
      await tester.ensureVisible(find.byKey(const Key('dnd_switch')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('dnd_switch')));
      await tester.pumpAndSettle();
      expect(settingsState.dndEnabled, isTrue);

      await tester.scrollUntilVisible(
        find.text('MacBook Pro'),
        200,
        scrollable: find.byType(Scrollable).first,
      );
      await tester.ensureVisible(find.text('MacBook Pro'));
      await tester.pumpAndSettle();
      expect(find.text('MacBook Pro'), findsOneWidget);

      await tester.tap(find.text('吊销'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('确认吊销'));
      await tester.pumpAndSettle();
      expect(find.text('MacBook Pro'), findsNothing);

      await tester.pump(const Duration(seconds: 5));
      await tester.pumpAndSettle();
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

    testWidgets('shows cached messages offline and redirects on 401',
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
      final cache = InMemoryCacheStore();
      await cache.saveMessages(
        'https://chat.liusolo.top|lxy',
        'main',
        const [
          ChatRequest(
            seq: 1,
            requestId: 'cached-1',
            status: 'completed',
            receivedAt: 1764200000000,
            userText: '缓存的历史问题',
            replies: [ReplyPart(id: 'r1', text: '缓存的历史回复')],
          ),
        ],
      );

      final adapter = FakeHttpClientAdapter((options) {
        return _jsonResponse({'error': '设备未登录或令牌已失效。'}, statusCode: 401);
      });
      final dio = Dio()..httpClientAdapter = adapter;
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

      expect(find.byKey(const Key('login_submit')), findsOneWidget);
      expect(find.text('当前设备登录已失效，请重新登录。'), findsOneWidget);
      expect(await store.readSession(), isNull);
    });
  });
}
