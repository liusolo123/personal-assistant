import 'dart:io';

import 'package:dio/dio.dart';

import '../models/auth_session.dart';
import '../models/chat_models.dart';
import '../models/device_info.dart';
import '../models/github_models.dart';
import '../models/memory_models.dart';
import '../models/persona_models.dart';
import '../models/task_models.dart';
import '../models/thread_models.dart';
import '../models/voice_models.dart';
import 'app_config.dart';

class ApiException implements Exception {
  const ApiException({
    required this.message,
    this.statusCode,
    this.retryAfterSeconds,
    this.code,
    this.hasText,
    this.fieldErrors,
    this.payload,
  });

  final String message;
  final int? statusCode;
  final int? retryAfterSeconds;
  final String? code;
  final bool? hasText;

  /// Field-level validation messages returned by the server, keyed by field name.
  final Map<String, String>? fieldErrors;

  /// The decoded JSON body, when the endpoint returned an object.
  final Map<String, dynamic>? payload;

  @override
  String toString() => message;
}

class ApiClient {
  ApiClient({
    required this._tokenProvider,
    required this._serverUrlProvider,
    required this._onUnauthorized,
    Dio? dio,
  }) : _dio =
           dio ??
           Dio(
             BaseOptions(
               connectTimeout: const Duration(seconds: 15),
               receiveTimeout: const Duration(seconds: 30),
               sendTimeout: const Duration(seconds: 30),
               headers: const {'Accept': 'application/json'},
             ),
           ) {
    _dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) {
          if (options.baseUrl.isEmpty) {
            options.baseUrl = AppConfig.normalizeServerUrl(_serverUrlProvider());
          }
          final skipAuth = options.extra['skipAuth'] == true;
          if (!skipAuth) {
            final token = _tokenProvider();
            if (token != null && token.isNotEmpty) {
              options.headers['Authorization'] = 'Bearer $token';
            }
          }
          handler.next(options);
        },
        onError: (err, handler) async {
          final status = err.response?.statusCode;
          final skipAuth = err.requestOptions.extra['skipAuth'] == true;
          final skipUnauthorized =
              err.requestOptions.extra['skipUnauthorizedCallback'] == true;
          if (status == 401 && !skipAuth && !skipUnauthorized) {
            await _onUnauthorized();
          }
          handler.next(err);
        },
      ),
    );
  }

  final String? Function() _tokenProvider;
  final String Function() _serverUrlProvider;
  final Future<void> Function() _onUnauthorized;
  final Dio _dio;

  Future<LoginResponse> login({
    required String serverUrl,
    required String username,
    required String password,
    required String deviceName,
    String platform = AppConfig.clientPlatform,
  }) async {
    final baseUrl = AppConfig.normalizeServerUrl(serverUrl);
    try {
      final response = await _dio.post<Map<String, dynamic>>(
        '$baseUrl/api/client/login',
        data: {
          'username': username,
          'password': password,
          'deviceName': deviceName,
          'platform': platform,
        },
        options: Options(
          contentType: Headers.jsonContentType,
          extra: const {'skipAuth': true},
        ),
      );
      final data = response.data;
      if (data == null) {
        throw const ApiException(message: '服务端返回了空的登录响应。');
      }
      return LoginResponse.fromJson(data);
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<ClientSessionInfo> getSession() async {
    try {
      final response = await _dio.get<Map<String, dynamic>>(
        '/api/client/v1/session',
      );
      final data = response.data;
      if (data == null) {
        throw const ApiException(message: '服务端返回了空的会话信息。');
      }
      return ClientSessionInfo.fromJson(data);
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<List<DeviceInfo>> listDevices() async {
    try {
      final response = await _dio.get<Map<String, dynamic>>(
        '/api/client/devices',
      );
      final data = response.data;
      final rawList = data?['devices'];
      if (rawList is! List) {
        return const [];
      }
      return rawList
          .whereType<Map<String, dynamic>>()
          .map(DeviceInfo.fromJson)
          .toList(growable: false);
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<void> revokeDevice(String deviceId) async {
    try {
      await _dio.delete<void>('/api/client/devices/$deviceId');
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<void> logout() async {
    try {
      await _dio.post<void>(
        '/api/client/logout',
        options: Options(
          extra: const {'skipUnauthorizedCallback': true},
        ),
      );
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  static String threadBasePath(String threadId) {
    return threadId == AppConfig.mainThreadId
        ? '/api/client/v1/main'
        : '/api/client/v1/threads/$threadId';
  }

  Uri buildClientEventsUri({int? afterNotificationSeq}) {
    final base = AppConfig.normalizeServerUrl(_serverUrlProvider());
    final query = afterNotificationSeq != null
        ? '?afterNotificationSeq=$afterNotificationSeq'
        : '';
    return Uri.parse('$base/api/client/v1/events$query');
  }

  Uri buildThreadEventsUri(String threadId) {
    final base = AppConfig.normalizeServerUrl(_serverUrlProvider());
    return Uri.parse('$base${threadBasePath(threadId)}/events');
  }

  Uri buildVoiceWsUri(String threadId) {
    final base = Uri.parse(AppConfig.normalizeServerUrl(_serverUrlProvider()));
    final wsScheme = base.scheme == 'https' ? 'wss' : 'ws';
    final prefix = base.path.endsWith('/')
        ? base.path.substring(0, base.path.length - 1)
        : base.path;
    return base.replace(
      scheme: wsScheme,
      path: '$prefix/api/client/v1/voice',
      queryParameters: {'threadId': threadId},
    );
  }

  Future<VoiceStatus> getVoiceStatus() async {
    try {
      final response =
          await _dio.get<Map<String, dynamic>>('/api/client/v1/voice/status');
      final data = response.data;
      if (data == null) return const VoiceStatus();
      return VoiceStatus.fromJson(data);
    } on DioException catch (e) {
      if (e.response?.statusCode == 404 || e.response?.statusCode == 503) {
        return const VoiceStatus();
      }
      throw _mapDioException(e);
    }
  }

  Future<PersonaSnapshot> getPersona() async {
    try {
      final response =
          await _dio.get<Map<String, dynamic>>('/api/client/v1/persona');
      final data = response.data;
      if (data == null) {
        throw const ApiException(message: '服务端返回了空的角色设定。');
      }
      return PersonaSnapshot.fromJson(data);
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<PersonaSnapshot> savePersona(
    PersonaFields fields, {
    int? version,
  }) async {
    try {
      final response = await _dio.put<Map<String, dynamic>>(
        '/api/client/v1/persona',
        data: {
          ...fields.toJson(),
          'version': ?version,
        },
        options: Options(contentType: Headers.jsonContentType),
      );
      final data = response.data;
      if (data == null) {
        throw const ApiException(message: '服务端返回了空的角色设定。');
      }
      return PersonaSnapshot.fromJson(data);
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<PersonaSnapshot> confirmPersonaDraft(String draftId) async {
    try {
      final response = await _dio.post<Map<String, dynamic>>(
        '/api/client/v1/persona/drafts/${Uri.encodeComponent(draftId)}/confirm',
        data: const <String, dynamic>{},
        options: Options(contentType: Headers.jsonContentType),
      );
      final data = response.data;
      if (data == null) {
        throw const ApiException(message: '服务端返回了空的角色设定。');
      }
      return PersonaSnapshot.fromJson(data);
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Map<String, String> authHeaders() {
    final token = _tokenProvider();
    if (token == null || token.isEmpty) return const {};
    return {'Authorization': 'Bearer $token'};
  }

  Future<GitHubStatus> getGitHubStatus() async {
    try {
      final response = await _dio.get<Map<String, dynamic>>(
        '/api/client/v1/github',
      );
      final data = response.data;
      if (data == null) {
        throw const ApiException(message: '服务端返回了空的 GitHub 状态。');
      }
      return GitHubStatus.fromJson(data);
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<GitHubSnapshot> saveGitHubToken(String token) async {
    try {
      final response = await _dio.put<Map<String, dynamic>>(
        '/api/client/v1/github',
        data: {'token': token},
        options: Options(
          contentType: Headers.jsonContentType,
          extra: const {'skipUnauthorizedCallback': true},
        ),
      );
      final data = response.data;
      if (data == null) {
        throw const ApiException(message: '服务端返回了空的 GitHub 状态。');
      }
      return GitHubSnapshot.fromJson(data);
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<GitHubConnection> testGitHub() async {
    try {
      final response = await _dio.post<Map<String, dynamic>>(
        '/api/client/v1/github/test',
        options: Options(
          contentType: Headers.jsonContentType,
          extra: const {'skipUnauthorizedCallback': true},
        ),
      );
      final data = response.data;
      if (data == null) {
        throw const ApiException(message: '服务端返回了空的 GitHub 连接结果。');
      }
      return GitHubConnection.fromJson(data);
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<GitHubStatus> clearGitHubToken() async {
    try {
      final response = await _dio.delete<Map<String, dynamic>>(
        '/api/client/v1/github',
        options: Options(
          extra: const {'skipUnauthorizedCallback': true},
        ),
      );
      final data = response.data;
      if (data == null) {
        throw const ApiException(message: '服务端返回了空的 GitHub 状态。');
      }
      return GitHubStatus.fromJson(data);
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<List<ThreadRow>> listThreads() async {
    try {
      final response = await _dio.get<List<dynamic>>('/api/client/v1/threads');
      final data = response.data;
      if (data == null) return const [];
      return data
          .whereType<Map<String, dynamic>>()
          .map(ThreadRow.fromJson)
          .toList(growable: false);
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<String> createThread(String title) async {
    try {
      final response = await _dio.post<Map<String, dynamic>>(
        '/api/client/v1/threads',
        data: {'title': title},
        options: Options(contentType: Headers.jsonContentType),
      );
      final id = response.data?['id'];
      if (id is! String || id.isEmpty) {
        throw const ApiException(message: '创建旁聊失败：服务端未返回会话编号。');
      }
      return id;
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<void> renameThread(String threadId, String title) async {
    try {
      await _dio.post<void>(
        '/api/client/v1/threads/$threadId/rename',
        data: {'title': title},
        options: Options(contentType: Headers.jsonContentType),
      );
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<void> archiveThread(String threadId) async {
    try {
      await _dio.post<void>(
        '/api/client/v1/threads/$threadId/archive',
        data: const <String, dynamic>{},
        options: Options(contentType: Headers.jsonContentType),
      );
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<void> restoreThread(String threadId) async {
    try {
      await _dio.post<void>(
        '/api/client/v1/threads/$threadId/restore',
        data: const <String, dynamic>{},
        options: Options(contentType: Headers.jsonContentType),
      );
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<void> confirmThread(String threadId) async {
    try {
      await _dio.post<void>(
        '/api/client/v1/threads/$threadId/confirm',
        data: const <String, dynamic>{},
        options: Options(contentType: Headers.jsonContentType),
      );
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<PublicModelsState> getModels() async {
    try {
      final response =
          await _dio.get<Map<String, dynamic>>('/api/client/v1/models');
      final data = response.data;
      if (data == null) return const PublicModelsState();
      return PublicModelsState.fromJson(data);
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<NotificationSummary> getNotifications() async {
    try {
      final response =
          await _dio.get<Map<String, dynamic>>('/api/client/v1/notifications');
      final data = response.data;
      if (data == null) return const NotificationSummary();
      return NotificationSummary.fromJson(data);
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<NotificationSummary> markThreadNotificationsRead(
    String threadId,
  ) async {
    try {
      final response = await _dio.post<Map<String, dynamic>>(
        '/api/client/v1/notifications/read',
        data: {'threadId': threadId},
        options: Options(contentType: Headers.jsonContentType),
      );
      final data = response.data;
      if (data == null) return const NotificationSummary();
      return NotificationSummary.fromJson(data);
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<ScheduledTasksSnapshot> listTasks() async {
    try {
      final response =
          await _dio.get<Map<String, dynamic>>('/api/client/v1/tasks');
      final data = response.data;
      if (data == null) {
        return const ScheduledTasksSnapshot(
          timeZone: '',
          activeLimit: 0,
          jobs: [],
        );
      }
      return ScheduledTasksSnapshot.fromJson(data);
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<List<TaskRunSummary>> listTaskRuns(String jobId) async {
    try {
      final response = await _dio.get<Map<String, dynamic>>(
        '/api/client/v1/tasks/${Uri.encodeComponent(jobId)}/runs',
      );
      final rawRuns = response.data?['runs'];
      if (rawRuns is! List) return const [];
      return rawRuns
          .whereType<Map<String, dynamic>>()
          .map(TaskRunSummary.fromJson)
          .toList(growable: false);
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<MemorySnapshot> getMemory() async {
    try {
      final response =
          await _dio.get<Map<String, dynamic>>('/api/client/v1/memory');
      final data = response.data;
      if (data == null) {
        throw const ApiException(message: '服务端返回了空的长期记忆。');
      }
      return MemorySnapshot.fromJson(data);
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<MemorySnapshot> saveMemory({
    required String version,
    required String markdown,
  }) async {
    try {
      final response = await _dio.post<Map<String, dynamic>>(
        '/api/client/v1/memory',
        data: {'version': version, 'markdown': markdown},
        options: Options(contentType: Headers.jsonContentType),
      );
      final data = response.data;
      if (data == null) {
        throw const ApiException(message: '服务端返回了空的长期记忆。');
      }
      return MemorySnapshot.fromJson(data);
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<ThreadSnapshot> getThreadSnapshot(
    String threadId, {
    int? before,
    int? limit,
  }) async {
    try {
      final query = <String, dynamic>{
        'before': ?before,
        'limit': ?limit,
      };
      final response = await _dio.get<Map<String, dynamic>>(
        threadBasePath(threadId),
        queryParameters: query.isEmpty ? null : query,
      );
      final data = response.data;
      if (data == null) return const ThreadSnapshot(requests: []);
      return ThreadSnapshot.fromJson(data);
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<void> sendMessage(
    String threadId, {
    required String requestId,
    required String text,
    String? attachmentDigest,
  }) async {
    try {
      await _dio.post<Map<String, dynamic>>(
        '${threadBasePath(threadId)}/messages',
        data: {
          'requestId': requestId,
          'text': text,
          'attachmentDigest': ?attachmentDigest,
        },
        options: Options(contentType: Headers.jsonContentType),
      );
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  String attachmentUrl(String threadId, String attachmentId) {
    final base = AppConfig.normalizeServerUrl(_serverUrlProvider());
    return '$base${threadBasePath(threadId)}/attachments/${Uri.encodeComponent(attachmentId)}';
  }

  Future<void> uploadAttachment(
    String threadId, {
    required String attachmentId,
    required String draftRequestId,
    required String fileName,
    required File file,
    void Function(int sent, int total)? onSendProgress,
  }) async {
    try {
      final length = await file.length();
      await _dio.put<Map<String, dynamic>>(
        '${threadBasePath(threadId)}/attachments/${Uri.encodeComponent(attachmentId)}',
        data: file.openRead(),
        onSendProgress: onSendProgress,
        options: Options(
          contentType: 'application/octet-stream',
          sendTimeout: const Duration(minutes: 2),
          receiveTimeout: const Duration(minutes: 2),
          headers: {
            Headers.contentLengthHeader: length,
            'X-Upload-Request': draftRequestId,
            'X-Filename': Uri.encodeComponent(fileName),
          },
        ),
      );
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<void> deleteAttachment(
    String threadId, {
    required String attachmentId,
    String? draftRequestId,
  }) async {
    try {
      await _dio.delete<void>(
        '${threadBasePath(threadId)}/attachments/${Uri.encodeComponent(attachmentId)}',
        options: Options(
          headers: draftRequestId != null
              ? {'X-Upload-Request': draftRequestId}
              : null,
        ),
      );
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<void> downloadAttachment(
    String threadId, {
    required String attachmentId,
    required String savePath,
  }) async {
    try {
      await _dio.download(
        '${threadBasePath(threadId)}/attachments/${Uri.encodeComponent(attachmentId)}',
        savePath,
        options: Options(receiveTimeout: const Duration(minutes: 2)),
      );
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<void> downloadOutput(
    String threadId, {
    required String outputId,
    required String savePath,
  }) async {
    try {
      await _dio.download(
        '${threadBasePath(threadId)}/outputs/${Uri.encodeComponent(outputId)}',
        savePath,
        options: Options(receiveTimeout: const Duration(minutes: 2)),
      );
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<void> deleteOutput(
    String threadId, {
    required String outputId,
  }) async {
    try {
      await _dio.delete<void>(
        '${threadBasePath(threadId)}/outputs/${Uri.encodeComponent(outputId)}',
      );
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<void> stopReply(
    String threadId, {
    required String requestId,
  }) async {
    try {
      await _dio.post<Map<String, dynamic>>(
        '${threadBasePath(threadId)}/stop',
        data: {'requestId': requestId},
        options: Options(contentType: Headers.jsonContentType),
      );
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<void> insertQueued(
    String threadId, {
    required String requestId,
    required String queuedRequestId,
  }) async {
    try {
      await _dio.post<Map<String, dynamic>>(
        '${threadBasePath(threadId)}/insert',
        data: {
          'requestId': requestId,
          'queuedRequestId': queuedRequestId,
        },
        options: Options(contentType: Headers.jsonContentType),
      );
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<void> resendMessage(
    String threadId, {
    required String requestId,
    required String sourceRequestId,
    bool includeAttachments = true,
  }) async {
    try {
      await _dio.post<Map<String, dynamic>>(
        '${threadBasePath(threadId)}/resend',
        data: {
          'requestId': requestId,
          'sourceRequestId': sourceRequestId,
          'includeAttachments': includeAttachments,
        },
        options: Options(contentType: Headers.jsonContentType),
      );
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  Future<ThreadModelSelection> setThreadModel(
    String threadId, {
    required String modelKey,
    String? thinkingLevel,
  }) async {
    try {
      final response = await _dio.post<Map<String, dynamic>>(
        '${threadBasePath(threadId)}/model',
        data: {
          'modelKey': modelKey,
          'thinkingLevel': ?thinkingLevel,
        },
        options: Options(contentType: Headers.jsonContentType),
      );
      final data = response.data;
      if (data == null) return const ThreadModelSelection();
      return ThreadModelSelection.fromJson(data);
    } on DioException catch (e) {
      throw _mapDioException(e);
    }
  }

  ApiException _mapDioException(DioException e) {
    final status = e.response?.statusCode;
    final data = e.response?.data;
    String? serverMessage;
    String? errorCode;
    bool? hasText;
    Map<String, String>? fieldErrors;
    Map<String, dynamic>? payload;
    if (data is Map) {
      final rawError = data['error'];
      if (rawError is String) {
        serverMessage = rawError.trim();
      } else if (rawError is Map) {
        final nestedMessage = rawError['message'];
        if (nestedMessage is String) serverMessage = nestedMessage.trim();
        final nestedCode = rawError['code'];
        if (nestedCode is String) errorCode = nestedCode;
      }
      if (data['code'] is String) {
        errorCode = data['code'] as String;
      }
      if (data['hasText'] is bool) {
        hasText = data['hasText'] as bool;
      }
      final rawFields = data['fields'];
      if (rawFields is Map) {
        final mapped = <String, String>{};
        for (final entry in rawFields.entries) {
          if (entry.key is String && entry.value is String) {
            mapped[entry.key as String] = entry.value as String;
          }
        }
        if (mapped.isNotEmpty) fieldErrors = mapped;
      }
      final mappedPayload = <String, dynamic>{};
      for (final entry in data.entries) {
        if (entry.key is String) {
          mappedPayload[entry.key as String] = entry.value;
        }
      }
      payload = mappedPayload;
    }
    int? retryAfter;
    final rawRetryAfter = e.response?.headers.value('retry-after');
    if (rawRetryAfter != null) {
      retryAfter = int.tryParse(rawRetryAfter.trim());
    }

    if (status == 429) {
      final base = serverMessage ?? '登录尝试过多，请稍后再试。';
      final suffix = retryAfter != null && retryAfter > 0
          ? '（约 $retryAfter 秒后重试）'
          : '';
      return ApiException(
        message: '$base$suffix',
        statusCode: status,
        retryAfterSeconds: retryAfter,
        payload: payload,
      );
    }

    if (serverMessage != null && serverMessage.isNotEmpty) {
      return ApiException(
        message: serverMessage,
        statusCode: status,
        code: errorCode,
        hasText: hasText,
        fieldErrors: fieldErrors,
        payload: payload,
      );
    }

    switch (e.type) {
      case DioExceptionType.connectionTimeout:
      case DioExceptionType.sendTimeout:
      case DioExceptionType.receiveTimeout:
      case DioExceptionType.transformTimeout:
        return ApiException(
          message: '请求超时，请检查网络连接或服务地址。',
          statusCode: status,
        );
      case DioExceptionType.connectionError:
        return ApiException(
          message: '无法连接到服务器，请检查网络或服务地址。',
          statusCode: status,
        );
      case DioExceptionType.badCertificate:
        return ApiException(
          message: '服务器 HTTPS 证书校验失败。',
          statusCode: status,
        );
      case DioExceptionType.cancel:
        return ApiException(message: '请求已取消。', statusCode: status);
      case DioExceptionType.badResponse:
      case DioExceptionType.unknown:
        return ApiException(
          message: status != null ? '请求失败（HTTP $status）。' : '网络请求异常，请稍后重试。',
          statusCode: status,
          payload: payload,
        );
    }
  }
}
