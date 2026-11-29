import 'dart:convert';
import 'dart:typed_data';

import 'package:assistant/app.dart';
import 'package:assistant/common/cache_db.dart';
import 'package:assistant/common/secure_store.dart';
import 'package:assistant/models/auth_session.dart';
import 'package:assistant/models/persona_models.dart';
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
  Future<String?> readServerUrl() async => null;

  @override
  Future<AuthSession?> readSession() async => _session;

  @override
  Future<void> writeServerUrl(String? url) async {}

  @override
  Future<void> writeSession(AuthSession session) async {
    _session = session;
  }
}

typedef _FakeHandler = ResponseBody Function(RequestOptions options);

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

const _token = 'panel_token_123456789012345678901234567890';

const _baselineMarkdown = '''## 用户陈述
- 喜欢在周末徒步（记忆 1）。

## 推测
- 可能偏好安静的周末（记忆 2）。
''';

const _savedMarkdown = '''## 用户陈述
- 喜欢在周末徒步（记忆 1）。
- 住在杭州（记忆 3）。

## 推测
- 可能偏好安静的周末（记忆 2）。
''';

Map<String, dynamic> _personaJson() {
  return PersonaSnapshot(
    fields: const PersonaFields(
      userAddress: '阿岚',
      assistantName: '小助',
      stylePresets: ['warm'],
      styleNotes: '先给结论。',
    ),
    initialized: true,
    version: 2,
    updatedAt: 1764203600000,
    presets: defaultStylePresets,
    limits: const PersonaLimits(),
    defaultAssistantName: defaultPersonaAssistantName,
    drafts: const [],
  ).toJson();
}

Map<String, dynamic> _memoryJson({
  String markdown = _baselineMarkdown,
  String version = '7-a1b2c3',
}) {
  return {
    'markdown': markdown,
    'version': version,
    'entries': [
      {'id': 'm1', 'text': '喜欢在周末徒步', 'kind': 'statement'},
      {'id': 'm2', 'text': '可能偏好安静的周末', 'kind': 'inference'},
    ],
    'changes': [
      {'revision': 7, 'at': 1764203200000, 'kind': 'edit', 'entries': 1},
    ],
    'forgottenAt': null,
    'needsReview': false,
  };
}

Map<String, dynamic> _job(
  String id,
  String title, {
  required String status,
  bool running = false,
  int? nextRunAt,
  int updatedAt = 1764200000000,
  String? lastStatus,
  int? lastRunAt,
}) {
  return {
    'id': id,
    'title': title,
    'mode': 'agent_run',
    'status': status,
    'reminderText': null,
    'nextRunAt': nextRunAt,
    'scheduleText': '每天 08:00',
    'lastRunAt': lastRunAt,
    'lastStatus': lastStatus,
    'lastReportText': null,
    'updatedAt': updatedAt,
    'running': running,
  };
}

class _Harness {
  _Harness({
    required this.adapter,
    required this.authState,
    required this.directoryState,
    required this.chatState,
    required this.settingsState,
  });

  final _FakeAdapter adapter;
  final AuthState authState;
  final DirectoryState directoryState;
  final ChatState chatState;
  final SettingsState settingsState;

  List<RequestOptions> requestsTo(String path, {String method = 'GET'}) {
    return adapter.requests
        .where((request) => request.method == method && request.path == path)
        .toList(growable: false);
  }
}

Future<_Harness> _pumpApp(
  WidgetTester tester, {
  required Map<String, dynamic> Function() memory,
  required Map<String, dynamic> Function(String markdown) saveMemory,
  int saveMemoryStatus = 200,
  Map<String, dynamic>? conflictLatest,
}) async {
  bool memorySectioned(String text) =>
      text.contains('## 用户陈述') && text.contains('## 推测');

  final adapter = _FakeAdapter((options) {
    final path = options.path;
    final method = options.method;
    if (path == '/api/client/v1/persona' && method == 'GET') {
      return _json(_personaJson());
    }
    if (path == '/api/client/v1/threads') {
      return _json([
        {'id': 'main', 'title': '主会话', 'state': 'active'},
      ]);
    }
    if (path == '/api/client/v1/models') {
      return _json({
        'defaultModelKey': 'opencode-go/flash',
        'models': [
          {
            'modelKey': 'opencode-go/flash',
            'displayName': 'DeepSeek Flash',
            'supportsImages': false,
            'reasoning': false,
            'supportedThinkingLevels': ['off'],
            'defaultThinkingLevel': 'off',
            'isDefault': true,
          },
          {
            'modelKey': 'opencode-go/pro',
            'displayName': 'DeepSeek Pro',
            'supportsImages': true,
            'reasoning': true,
            'supportedThinkingLevels': ['off', 'low', 'medium'],
            'defaultThinkingLevel': 'medium',
            'isDefault': false,
          },
        ],
      });
    }
    if (path == '/api/client/v1/notifications') {
      return _json({'unreadTotal': 0, 'byThread': {}});
    }
    if (path == '/api/client/v1/main') {
      return _json({
        'requests': [],
        'hasMore': false,
        'oldestSeq': 1,
        'modelSelection': {
          'effectiveModelKey': 'opencode-go/flash',
          'effectiveThinkingLevel': 'off',
          'fallbackApplied': false,
        },
      });
    }
    if (path == '/api/client/v1/main/model' && method == 'POST') {
      final body = options.data as Map<String, dynamic>;
      return _json({
        'selectedModelKey': body['modelKey'],
        'selectedThinkingLevel': body['thinkingLevel'],
        'effectiveModelKey': body['modelKey'],
        'effectiveThinkingLevel': body['thinkingLevel'] ?? 'off',
        'fallbackApplied': false,
      });
    }
    if (path == '/api/client/v1/voice/status') {
      return _json({'error': 'not found'}, statusCode: 404);
    }
    if (path == '/api/client/v1/tasks') {
      return _json({
        'timeZone': 'Asia/Shanghai',
        'activeLimit': 10,
        'jobs': [
          _job(
            'j-completed-2',
            '周末复盘归档',
            status: 'completed',
            nextRunAt: null,
            updatedAt: 1764100000000,
          ),
          _job('j-paused', '暂停的喝水提醒', status: 'paused'),
          _job(
            'j-active-later',
            '晚间总结',
            status: 'active',
            nextRunAt: 1764300000000,
          ),
          _job(
            'j-run',
            '正在执行的晨间简报',
            status: 'active',
            running: true,
            nextRunAt: 1764200600000,
          ),
          _job(
            'j-failed',
            '抓取失败的任务',
            status: 'active',
            nextRunAt: 1764200400000,
            lastStatus: 'failed',
            lastRunAt: 1764190000000,
          ),
          _job(
            'j-active-soon',
            '晨间简报',
            status: 'active',
            nextRunAt: 1764200200000,
            lastStatus: 'succeeded',
            lastRunAt: 1764190000000,
          ),
          _job('j-completed-1', '一次性提醒', status: 'completed'),
        ],
      });
    }
    if (path == '/api/client/v1/tasks/j-failed/runs') {
      return _json({
        'runs': [
          {
            'id': 'run-1',
            'jobId': 'j-failed',
            'trigger': 'scheduled',
            'status': 'failed',
            'attempts': 2,
            'startedAt': 1764190000000,
            'finishedAt': 1764190060000,
            'durationMs': 60000,
            'errorSummary': '连接超时\n远端服务未响应',
          },
        ],
      });
    }
    if (path == '/api/client/v1/memory' && method == 'GET') {
      return _json(memory());
    }
    if (path == '/api/client/v1/memory' && method == 'POST') {
      final body = options.data as Map<String, dynamic>;
      final latest = conflictLatest ?? memory();
      if (saveMemoryStatus == 409 && body['version'] != latest['version']) {
        return _json({'kind': 'conflict', 'latest': latest}, statusCode: 409);
      }
      final markdown = body['markdown'] as String? ?? '';
      if (!memorySectioned(markdown)) {
        return _json({
          'kind': 'unsectioned',
          'error': '每条记忆都要放在「## 用户陈述」或「## 推测」之下，两个标题都要保留。草稿未保存。',
        }, statusCode: 422);
      }
      return _json(saveMemory(markdown));
    }
    return _json({'error': 'not found'}, statusCode: 404);
  });

  final dio = Dio()..httpClientAdapter = adapter;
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

  return _Harness(
    adapter: adapter,
    authState: authState,
    directoryState: directoryState,
    chatState: chatState,
    settingsState: settingsState,
  );
}

Future<void> _openPanel(WidgetTester tester) async {
  await tester.tap(find.byKey(const Key('open_assistant_panel_button')));
  await tester.pumpAndSettle();
}

Future<void> _openTasksTab(WidgetTester tester) async {
  await _openPanel(tester);
  await tester.tap(find.byKey(const Key('panel_tab_tasks')));
  await tester.pumpAndSettle();
}

Future<void> _openMemoryDoc(WidgetTester tester) async {
  await _openPanel(tester);
  await tester.tap(find.byKey(const Key('panel_tab_persona')));
  await tester.pumpAndSettle();
  await tester.tap(find.byKey(const Key('panel_memory_card')));
  await tester.pumpAndSettle();
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
  });

  group('Assistant panel', () {
    testWidgets('model chip opens the model tab and applies a model', (
      tester,
    ) async {
      final harness = await _pumpApp(
        tester,
        memory: _memoryJson,
        saveMemory: (markdown) => _memoryJson(markdown: markdown),
      );

      await tester.tap(find.byKey(const Key('model_selector_chip')));
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('panel_tab_model')), findsOneWidget);
      expect(find.text('已生效'), findsOneWidget);
      expect(find.text('DeepSeek Pro'), findsOneWidget);

      await tester.tap(find.byKey(const Key('panel_model_opencode-go/pro')));
      await tester.pumpAndSettle();

      final requests = harness.requestsTo(
        '/api/client/v1/main/model',
        method: 'POST',
      );
      expect(requests, hasLength(1));
      final body = requests.single.data as Map<String, dynamic>;
      expect(body['modelKey'], 'opencode-go/pro');
      expect(body['thinkingLevel'], 'medium');
      expect(
        harness.chatState.modelSelection?.effectiveModelKey,
        'opencode-go/pro',
      );
    });

    testWidgets('tasks sort by status, collapse to five, and expose failures', (
      tester,
    ) async {
      await _pumpApp(
        tester,
        memory: _memoryJson,
        saveMemory: (markdown) => _memoryJson(markdown: markdown),
      );
      await _openTasksTab(tester);

      expect(find.text('正在执行的晨间简报'), findsOneWidget);
      expect(find.text('晨间简报'), findsOneWidget);
      expect(find.text('抓取失败的任务'), findsOneWidget);

      final runY = tester
          .getTopLeft(find.byKey(const Key('task_card_j-run')))
          .dy;
      final activeY = tester
          .getTopLeft(find.byKey(const Key('task_card_j-active-soon')))
          .dy;
      final pausedY = tester
          .getTopLeft(find.byKey(const Key('task_card_j-paused')))
          .dy;
      expect(runY, lessThan(activeY));
      expect(activeY, lessThan(pausedY));

      expect(find.byKey(const Key('task_card_j-completed-1')), findsNothing);
      expect(find.text('更多任务（2）'), findsOneWidget);

      await tester.tap(find.byKey(const Key('tasks_more_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('task_card_j-completed-1')), findsOneWidget);
      expect(find.byKey(const Key('task_card_j-completed-2')), findsOneWidget);

      await tester.tap(find.byKey(const Key('task_card_j-failed')));
      await tester.pumpAndSettle();
      expect(find.textContaining('失败原因：连接超时'), findsOneWidget);
    });

    testWidgets('memory editor saves, reports 422 inline, and guards back', (
      tester,
    ) async {
      final harness = await _pumpApp(
        tester,
        memory: _memoryJson,
        saveMemory: (markdown) =>
            _memoryJson(markdown: markdown, version: '8-d4e5f6'),
      );
      await _openMemoryDoc(tester);

      expect(find.text('版本 7-a1b2c3'), findsOneWidget);
      expect(find.byKey(const Key('memory_dirty_hint')), findsNothing);

      await tester.enterText(
        find.byKey(const Key('memory_editor_field')),
        _savedMarkdown,
      );
      await tester.pump();
      expect(find.byKey(const Key('memory_dirty_hint')), findsOneWidget);

      await tester.tap(find.byKey(const Key('memory_save_button')));
      await tester.pumpAndSettle();
      expect(find.text('已保存 · 记忆清单已更新'), findsOneWidget);
      expect(find.byKey(const Key('memory_dirty_hint')), findsNothing);
      final saves = harness.requestsTo('/api/client/v1/memory', method: 'POST');
      expect(saves, hasLength(1));
      expect(
        (saves.single.data as Map<String, dynamic>)['version'],
        '7-a1b2c3',
      );

      await tester.enterText(
        find.byKey(const Key('memory_editor_field')),
        '## 用户陈述\n- 没有推测分节\n',
      );
      await tester.tap(find.byKey(const Key('memory_save_button')));
      await tester.pumpAndSettle();
      expect(find.textContaining('两个标题都要保留'), findsOneWidget);

      await tester.tap(find.byKey(const Key('memory_close_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('discard_changes_dialog')), findsOneWidget);
      await tester.tap(find.byKey(const Key('discard_changes_keep_editing')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('memory_editor_field')), findsOneWidget);

      await tester.tap(find.byKey(const Key('memory_close_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('discard_changes_confirm')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('panel_memory_card')), findsOneWidget);
    });

    testWidgets('memory conflict adopts the latest version', (tester) async {
      final latest = _memoryJson(
        markdown: '## 用户陈述\n- 远端新增（记忆 9）。\n\n## 推测\n',
        version: '9-ffff00',
      );
      await _pumpApp(
        tester,
        memory: _memoryJson,
        saveMemory: (markdown) =>
            _memoryJson(markdown: markdown, version: '9-ffff00'),
        saveMemoryStatus: 409,
        conflictLatest: latest,
      );
      await _openMemoryDoc(tester);

      await tester.enterText(
        find.byKey(const Key('memory_editor_field')),
        _savedMarkdown,
      );
      await tester.tap(find.byKey(const Key('memory_save_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('memory_conflict_banner')), findsOneWidget);

      await tester.tap(find.byKey(const Key('memory_conflict_adopt')));
      await tester.pumpAndSettle();
      final editor = tester.widget<TextField>(
        find.byKey(const Key('memory_editor_field')),
      );
      expect(editor.controller?.text, contains('远端新增'));
      expect(find.byKey(const Key('memory_conflict_banner')), findsNothing);
      expect(find.byKey(const Key('memory_dirty_hint')), findsNothing);
      expect(find.text('版本 9-ffff00'), findsOneWidget);
    });

    testWidgets('memory conflict can keep the draft on the latest base', (
      tester,
    ) async {
      final latest = _memoryJson(
        markdown: '## 用户陈述\n- 远端新增（记忆 9）。\n\n## 推测\n',
        version: '9-ffff00',
      );
      await _pumpApp(
        tester,
        memory: _memoryJson,
        saveMemory: (markdown) =>
            _memoryJson(markdown: markdown, version: '9-ffff00'),
        saveMemoryStatus: 409,
        conflictLatest: latest,
      );
      await _openMemoryDoc(tester);

      await tester.enterText(
        find.byKey(const Key('memory_editor_field')),
        _savedMarkdown,
      );
      await tester.tap(find.byKey(const Key('memory_save_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('memory_conflict_banner')), findsOneWidget);

      await tester.tap(find.byKey(const Key('memory_conflict_keep')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('memory_conflict_banner')), findsNothing);
      expect(find.text('已保存 · 记忆清单已更新'), findsOneWidget);
      expect(find.byKey(const Key('memory_dirty_hint')), findsNothing);
    });
  });
}
