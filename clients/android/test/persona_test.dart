import 'dart:convert';
import 'dart:typed_data';

import 'package:assistant/app.dart';
import 'package:assistant/common/app_theme.dart';
import 'package:assistant/common/cache_db.dart';
import 'package:assistant/common/secure_store.dart';
import 'package:assistant/common/sse_client.dart';
import 'package:assistant/models/auth_session.dart';
import 'package:assistant/models/persona_models.dart';
import 'package:assistant/models/voice_models.dart';
import 'package:assistant/states/auth_state.dart';
import 'package:assistant/states/chat_state.dart';
import 'package:assistant/states/directory_state.dart';
import 'package:assistant/states/settings_state.dart';
import 'package:assistant/widgets/voice_transcript_bubble.dart';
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

const _token = 'persona_token_123456789012345678901234567890';

Map<String, dynamic> _draftJson({
  required String id,
  required String threadId,
  required String requestId,
  String assistantName = '小助',
  String status = 'pending',
  String? reason,
  bool keepDefault = false,
}) {
  return {
    'id': id,
    'threadId': threadId,
    'requestId': requestId,
    'fields': {
      'userAddress': '阿岚',
      'assistantName': assistantName,
      'stylePresets': ['warm'],
      'styleNotes': '先给结论。',
      'basePersona': '像一位可靠的搭档。',
    },
    'keepDefault': keepDefault,
    'status': status,
    'reason': reason,
    'createdAt': 1764200000000,
    'resolvedAt': status == 'pending' ? null : 1764200100000,
  };
}

PersonaSnapshot _persona({
  String userAddress = '',
  String assistantName = '',
  List<String> stylePresets = const [],
  String styleNotes = '',
  String basePersona = '',
  bool initialized = false,
  int version = 0,
  List<PersonaDraft> drafts = const [],
}) {
  return PersonaSnapshot(
    fields: PersonaFields(
      userAddress: userAddress,
      assistantName: assistantName,
      stylePresets: stylePresets,
      styleNotes: styleNotes,
      basePersona: basePersona,
    ),
    initialized: initialized,
    version: version,
    updatedAt: version == 0 ? null : 1764203600000,
    presets: defaultStylePresets,
    limits: const PersonaLimits(),
    defaultAssistantName: defaultPersonaAssistantName,
    drafts: drafts,
  );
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

  int get personaPutCount => adapter.requests
      .where((request) =>
          request.method == 'PUT' &&
          request.path == '/api/client/v1/persona')
      .length;

  bool get confirmedDraft =>
      adapter.requests.any((request) =>
          request.method == 'POST' &&
          request.path.startsWith('/api/client/v1/persona/drafts/'));
}

Future<_Harness> _pumpApp(
  WidgetTester tester, {
  required Map<String, dynamic> persona,
  required List<Map<String, dynamic>> messages,
  Map<String, dynamic>? personaSaveError,
}) async {
  // The persona form is a long scrolling list; a tall viewport keeps every
  // field built so the test can address them without scrolling.
  tester.view.physicalSize = const Size(1100, 2600);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);

  var personaState = PersonaSnapshot.fromJson(persona);
  final adapter = _FakeAdapter((options) {
    final path = options.path;
    if (path == '/api/client/v1/persona') {
      if (options.method == 'PUT') {
        if (personaSaveError != null) {
          return _json(personaSaveError, statusCode: 400);
        }
        final body = options.data as Map<String, dynamic>;
        final drafts = personaState.drafts
            .map(
              (draft) => draft.isPending
                  ? PersonaDraft(
                      id: draft.id,
                      threadId: draft.threadId,
                      requestId: draft.requestId,
                      fields: draft.fields,
                      keepDefault: draft.keepDefault,
                      status: 'superseded',
                      reason: 'manual_save',
                      createdAt: draft.createdAt,
                      resolvedAt: 1764200200000,
                    )
                  : draft,
            )
            .toList(growable: false);
        personaState = _persona(
          userAddress: body['userAddress'] as String? ?? '',
          assistantName: body['assistantName'] as String? ?? '',
          stylePresets: (body['stylePresets'] as List? ?? const [])
              .whereType<String>()
              .toList(growable: false),
          styleNotes: body['styleNotes'] as String? ?? '',
          basePersona: body['basePersona'] as String? ?? '',
          initialized: true,
          version: personaState.version + 1,
          drafts: drafts,
        );
        return _json(personaState.toJson());
      }
      return _json(personaState.toJson());
    }
    final confirm =
        RegExp(r'^/api/client/v1/persona/drafts/([^/]+)/confirm$')
            .firstMatch(path);
    if (confirm != null && options.method == 'POST') {
      final draftId = confirm.group(1);
      final target =
          personaState.drafts.where((draft) => draft.id == draftId).firstOrNull;
      if (target == null || !target.isPending) {
        return _json(
          {'kind': 'conflict', 'error': '这份角色设定草案已失效，不能再确认。'},
          statusCode: 409,
        );
      }
      final drafts = personaState.drafts
          .map(
            (draft) => draft.id == draftId
                ? PersonaDraft(
                    id: draft.id,
                    threadId: draft.threadId,
                    requestId: draft.requestId,
                    fields: draft.fields,
                    keepDefault: draft.keepDefault,
                    status: 'confirmed',
                    reason: null,
                    createdAt: draft.createdAt,
                    resolvedAt: 1764200300000,
                  )
                : draft.isPending
                    ? PersonaDraft(
                        id: draft.id,
                        threadId: draft.threadId,
                        requestId: draft.requestId,
                        fields: draft.fields,
                        keepDefault: draft.keepDefault,
                        status: 'superseded',
                        reason: 'replaced',
                        createdAt: draft.createdAt,
                        resolvedAt: 1764200300000,
                      )
                    : draft,
          )
          .toList(growable: false);
      final fields = target.keepDefault ? const PersonaFields() : target.fields;
      personaState = _persona(
        userAddress: fields.userAddress,
        assistantName: fields.assistantName,
        stylePresets: fields.stylePresets,
        styleNotes: fields.styleNotes,
        basePersona: fields.basePersona,
        initialized: true,
        version: personaState.version + 1,
        drafts: drafts,
      );
      return _json(personaState.toJson());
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
        'requests': messages,
        'hasMore': false,
        'oldestSeq': 1,
      });
    }
    if (path == '/api/client/v1/voice/status') {
      return _json({'error': 'not found'}, statusCode: 404);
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

Future<void> _openPersonaFromPanel(WidgetTester tester) async {
  await tester.tap(find.byKey(const Key('open_assistant_panel_button')));
  await tester.pumpAndSettle();
  await tester.tap(find.byKey(const Key('panel_tab_persona')));
  await tester.pumpAndSettle();
  await tester.tap(find.byKey(const Key('panel_persona_card')));
  await tester.pumpAndSettle();
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
  });

  group('Persona UI', () {
    testWidgets('opens from chat and settings, validates, saves, and updates names',
        (tester) async {
      final harness = await _pumpApp(
        tester,
        persona: _persona().toJson(),
        messages: [
          {
            'seq': 1,
            'requestId': 'req-guide',
            'status': 'completed',
            'receivedAt': 1764200000000,
            'displayKind': 'persona_onboarding',
            'user': {'text': null},
            'replies': [
              {'id': 'r0', 'text': '你好，我是你的个人助理 Clio。'},
            ],
          },
        ],
      );

      // The static onboarding guide renders as an assistant message only.
      expect(find.byKey(const Key('user_message_req-guide')), findsNothing);
      expect(find.textContaining('定时任务'), findsNothing);
      expect(find.text('助理'), findsWidgets);

      // The floating chat entry opens the full-screen assistant panel.
      expect(
        find.byKey(const Key('open_assistant_panel_button')),
        findsOneWidget,
      );
      await tester.tap(find.byKey(const Key('open_assistant_panel_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('panel_tab_model')), findsOneWidget);
      expect(find.byKey(const Key('panel_tab_tasks')), findsOneWidget);
      expect(find.byKey(const Key('panel_tab_persona')), findsOneWidget);
      await tester.tap(find.byKey(const Key('panel_tab_persona')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('panel_persona_card')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('persona_save_button')), findsOneWidget);

      // Over-limit text is rejected locally without a request.
      await tester.enterText(
        find.byKey(const Key('persona_assistant_name_field')),
        'a' * 31,
      );
      await tester.pump();
      expect(find.text('31/30'), findsOneWidget);
      await tester.tap(find.byKey(const Key('persona_save_button')));
      await tester.pumpAndSettle();
      expect(find.text('最多 30 个字。'), findsOneWidget);
      expect(harness.personaPutCount, 0);

      // A valid save reaches the server and updates the chat names.
      await tester.enterText(
        find.byKey(const Key('persona_user_address_field')),
        '阿岚',
      );
      await tester.enterText(
        find.byKey(const Key('persona_assistant_name_field')),
        '小助',
      );
      await tester.tap(find.byKey(const Key('persona_preset_warm')));
      await tester.enterText(
        find.byKey(const Key('persona_style_notes_field')),
        '先给结论。',
      );
      await tester.pump();
      await tester.tap(find.byKey(const Key('persona_save_button')));
      await tester.pumpAndSettle();
      expect(harness.personaPutCount, 1);
      expect(find.text('角色设定已保存'), findsOneWidget);

      await tester.tap(find.byKey(const Key('persona_close_button')));
      await tester.pumpAndSettle();

      // Let the save snackbar time out; it would otherwise cover the drawer.
      await tester.pump(const Duration(seconds: 5));
      await tester.pumpAndSettle();

      // Persona was pushed from the panel; close the panel before asserting chat.
      await tester.tap(find.byKey(const Key('assistant_panel_close_button')));
      await tester.pumpAndSettle();

      final input = tester.widget<TextField>(
        find.byKey(const Key('chat_input_field')),
      );
      expect(input.decoration?.hintText, '发消息给小助…');
      expect(find.text('小助'), findsWidgets);

      // Settings keeps a second entrance to the same panel.
      await tester.tap(find.byKey(const Key('open_drawer_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('drawer_settings_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('settings_persona_entry')), findsOneWidget);
      await tester.tap(find.byKey(const Key('settings_persona_entry')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('persona_save_button')), findsOneWidget);
      expect(find.text('小助'), findsOneWidget);
    });

    testWidgets('guards unsaved persona edits on close', (tester) async {
      await _pumpApp(
        tester,
        persona: _persona(initialized: true, version: 1).toJson(),
        messages: const [],
      );
      await _openPersonaFromPanel(tester);

      await tester.enterText(
        find.byKey(const Key('persona_assistant_name_field')),
        '小助',
      );
      await tester.pump();
      await tester.tap(find.byKey(const Key('persona_close_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('discard_changes_dialog')), findsOneWidget);

      await tester.tap(find.byKey(const Key('discard_changes_keep_editing')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('persona_save_button')), findsOneWidget);

      await tester.tap(find.byKey(const Key('persona_close_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('discard_changes_confirm')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('panel_persona_card')), findsOneWidget);
    });

    testWidgets('restores defaults without unlocking a manually initialized persona',
        (tester) async {
      final harness = await _pumpApp(
        tester,
        persona: _persona(
          userAddress: '阿岚',
          assistantName: '小助',
          stylePresets: const ['warm'],
          styleNotes: '先给结论。',
          basePersona: '像一位可靠的搭档。',
          initialized: true,
          version: 2,
        ).toJson(),
        messages: const [],
      );

      await _openPersonaFromPanel(tester);
      await tester.tap(find.byKey(const Key('persona_reset_button')));
      await tester.pumpAndSettle();
      expect(find.text('已清空全部字段，点击「保存」后生效。'), findsOneWidget);

      await tester.tap(find.byKey(const Key('persona_save_button')));
      await tester.pumpAndSettle();
      expect(harness.personaPutCount, 1);
      final saved = harness.adapter.requests.last;
      expect(saved.data, isA<Map<String, dynamic>>());
      expect(harness.directoryState.persona?.initialized, isTrue);
      expect(harness.directoryState.persona?.fields.isEmpty, isTrue);
      expect(harness.directoryState.assistantName, '助理');
      expect(
        harness.directoryState.persona?.defaultAssistantName,
        'Clio',
      );
    });

    testWidgets('shows server field errors and keeps the edits', (tester) async {
      final harness = await _pumpApp(
        tester,
        persona: _persona(initialized: true, version: 1).toJson(),
        messages: const [],
        personaSaveError: const {
          'error': '部分字段需要修正。',
          'fields': {'basePersona': '最多 800 个字。'},
        },
      );

      await _openPersonaFromPanel(tester);
      await tester.enterText(
        find.byKey(const Key('persona_assistant_name_field')),
        '小助',
      );
      await tester.enterText(
        find.byKey(const Key('persona_base_persona_field')),
        '像一位可靠的搭档。',
      );
      await tester.tap(find.byKey(const Key('persona_save_button')));
      await tester.pumpAndSettle();

      expect(harness.personaPutCount, 1);
      expect(find.text('部分字段需要修正。'), findsOneWidget);
      expect(find.text('最多 800 个字。'), findsOneWidget);
      final field = tester.widget<TextField>(
        find.byKey(const Key('persona_base_persona_field')),
      );
      expect(field.controller?.text, '像一位可靠的搭档。');
      expect(harness.directoryState.persona?.version, 1);
    });

    testWidgets('shows a pending draft card, confirms it, and keeps old drafts expired',
        (tester) async {
      final superseded = PersonaDraft.fromJson(
        _draftJson(
          id: '33333333-3333-4333-8333-333333333333',
          threadId: 'main',
          requestId: 'req-old',
          assistantName: '旧称呼',
          status: 'superseded',
          reason: 'replaced',
        ),
      );
      final pending = PersonaDraft.fromJson(
        _draftJson(
          id: '44444444-4444-4444-8444-444444444444',
          threadId: 'main',
          requestId: 'req-draft',
        ),
      );
      final harness = await _pumpApp(
        tester,
        persona: _persona(drafts: [superseded, pending]).toJson(),
        messages: [
          {
            'seq': 1,
            'requestId': 'req-old',
            'status': 'completed',
            'receivedAt': 1764200000000,
            'user': {'text': '帮我定一下称呼'},
            'replies': [
              {'id': 'r1', 'text': '这是第一版草案。'},
            ],
          },
          {
            'seq': 2,
            'requestId': 'req-draft',
            'status': 'completed',
            'receivedAt': 1764200100000,
            'user': {'text': '再改一下'},
            'replies': [
              {'id': 'r2', 'text': '已更新草案。'},
            ],
          },
        ],
      );

      expect(find.byKey(const Key('persona_draft_card_33333333-3333-4333-8333-333333333333')), findsOneWidget);
      expect(find.text('已被新的草案取代'), findsOneWidget);
      expect(
        find.byKey(const Key('persona_draft_confirm_33333333-3333-4333-8333-333333333333')),
        findsNothing,
      );

      await tester.tap(
        find.byKey(const Key('persona_draft_confirm_44444444-4444-4444-8444-444444444444')),
      );
      await tester.pumpAndSettle();
      expect(harness.confirmedDraft, isTrue);
      expect(find.text('已保存'), findsOneWidget);
      expect(find.text('小助'), findsWidgets);
      expect(find.byKey(const Key('chat_input_field')), findsOneWidget);
    });
  });

  group('Persona events', () {
    test('aggregate stream refreshes names and drafts, ready snapshot restores state',
        () async {
      final adapter = _FakeAdapter((options) {
        if (options.path == '/api/client/v1/persona') {
          return _json(_persona(assistantName: '小助', version: 1).toJson());
        }
        if (options.path == '/api/client/v1/threads') {
          return _json([
            {'id': 'main', 'title': '主会话', 'state': 'active'},
          ]);
        }
        if (options.path == '/api/client/v1/models') {
          return _json({'defaultModelKey': null, 'models': []});
        }
        if (options.path == '/api/client/v1/notifications') {
          return _json({'unreadTotal': 0, 'byThread': {}});
        }
        return _json({'error': 'not found'}, statusCode: 404);
      });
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
      final authState = AuthState(
        store: store,
        dio: Dio()..httpClientAdapter = adapter,
      );
      await authState.restore();
      final directory = DirectoryState(
        authState: authState,
        cache: InMemoryCacheStore(),
        enableSse: false,
      );
      await directory.refreshAll();
      expect(directory.assistantName, '小助');

      directory.applyClientEvent(
        SseEvent(
          event: 'persona',
          data: jsonEncode(
            _persona(
              assistantName: '阿助',
              initialized: true,
              version: 2,
            ).toJson(),
          ),
        ),
      );
      expect(directory.assistantName, '阿助');
      expect(directory.persona?.initialized, isTrue);

      final pending = _draftJson(
        id: '55555555-5555-4555-8555-555555555555',
        threadId: 'main',
        requestId: 'req-draft',
      );
      directory.applyClientEvent(
        SseEvent(
          event: 'ready',
          data: jsonEncode({
            'serverTime': 1764204000000,
            'latestNotificationSeq': 0,
            'unreadTotal': 0,
            'byThread': <String, int>{},
            'threads': [
              {'id': 'main', 'title': '主会话', 'state': 'active'},
            ],
            'models': {'defaultModelKey': null, 'models': []},
            'persona': _persona(version: 3, drafts: [
              PersonaDraft.fromJson(pending),
            ]).toJson(),
          }),
        ),
      );
      expect(directory.persona?.version, 3);
      expect(directory.assistantName, '助理');
      expect(directory.persona?.draftForRequest('req-draft')?.isPending, isTrue);
    });
  });

  testWidgets('voice transcript labels use the configured assistant name',
      (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Column(
            children: [
              VoiceTranscriptBubble(
                role: VoiceSpeakerRole.assistant,
                text: '好的，我记下了。',
                interrupted: false,
                live: false,
                palette: AppPalette.light,
                assistantName: '小助',
              ),
              VoiceTranscriptBubble(
                role: VoiceSpeakerRole.user,
                text: '明天提醒我。',
                interrupted: false,
                live: false,
                palette: AppPalette.light,
                assistantName: '小助',
              ),
            ],
          ),
        ),
      ),
    );

    expect(find.text('小助'), findsOneWidget);
    expect(find.text('助理'), findsNothing);
    expect(find.text('我'), findsOneWidget);
  });
}