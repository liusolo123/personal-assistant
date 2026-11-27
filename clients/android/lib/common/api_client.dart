import 'package:dio/dio.dart';

import '../models/auth_session.dart';
import '../models/device_info.dart';
import 'app_config.dart';

class ApiException implements Exception {
  const ApiException({
    required this.message,
    this.statusCode,
    this.retryAfterSeconds,
  });

  final String message;
  final int? statusCode;
  final int? retryAfterSeconds;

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

  ApiException _mapDioException(DioException e) {
    final status = e.response?.statusCode;
    final data = e.response?.data;
    String? serverMessage;
    if (data is Map && data['error'] is String) {
      serverMessage = (data['error'] as String).trim();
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
      );
    }

    if (serverMessage != null && serverMessage.isNotEmpty) {
      return ApiException(message: serverMessage, statusCode: status);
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
        );
    }
  }
}
