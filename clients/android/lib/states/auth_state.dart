import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart';

import '../common/api_client.dart';
import '../common/app_config.dart';
import '../common/secure_store.dart';
import '../models/auth_session.dart';
import '../models/device_info.dart';

class AuthState extends ChangeNotifier {
  AuthState({
    required this._store,
    Dio? dio,
  }) {
    _apiClient = ApiClient(
      tokenProvider: () => _session?.token,
      serverUrlProvider: () => _serverUrl,
      onUnauthorized: handleUnauthorized,
      dio: dio,
    );
  }

  final SecureStore _store;
  late final ApiClient _apiClient;

  AuthSession? _session;
  String _serverUrl = AppConfig.defaultServerUrl;
  bool _initialized = false;
  bool _handlingUnauthorized = false;
  String? _notice;

  ClientSessionInfo? _verifiedSession;
  bool _verifyingSession = false;
  String? _sessionError;

  ApiClient get api => _apiClient;
  AuthSession? get session => _session;
  bool get isAuthenticated => _session != null;
  bool get initialized => _initialized;
  String get serverUrl => _serverUrl;
  String? get notice => _notice;

  ClientSessionInfo? get verifiedSession => _verifiedSession;
  bool get verifyingSession => _verifyingSession;
  String? get sessionError => _sessionError;

  Future<void> restore() async {
    final savedUrl = await _store.readServerUrl();
    if (savedUrl != null && savedUrl.trim().isNotEmpty) {
      _serverUrl = AppConfig.normalizeServerUrl(savedUrl);
    }
    final savedSession = await _store.readSession();
    if (savedSession != null) {
      _session = savedSession;
      _serverUrl = AppConfig.normalizeServerUrl(savedSession.serverUrl);
    }
    _initialized = true;
    notifyListeners();
  }

  Future<void> login({
    required String serverUrl,
    required String username,
    required String password,
    required String deviceName,
  }) async {
    final normalizedUrl = AppConfig.normalizeServerUrl(serverUrl);
    final result = await _apiClient.login(
      serverUrl: normalizedUrl,
      username: username.trim(),
      password: password,
      deviceName: deviceName.trim(),
    );
    final nextSession = AuthSession(
      serverUrl: normalizedUrl,
      token: result.token,
      username: result.username,
      deviceId: result.device.id,
      deviceName: result.device.deviceName,
    );
    await _store.writeSession(nextSession);
    _serverUrl = normalizedUrl;
    _session = nextSession;
    _notice = null;
    _verifiedSession = null;
    _sessionError = null;
    notifyListeners();
  }

  Future<void> verifySession() async {
    if (_session == null || _verifyingSession) return;
    _verifyingSession = true;
    _sessionError = null;
    notifyListeners();
    try {
      final info = await _apiClient.getSession();
      if (_session != null) {
        _verifiedSession = info;
      }
    } on ApiException catch (e) {
      if (_session != null) {
        _sessionError = e.message;
      }
    } finally {
      _verifyingSession = false;
      notifyListeners();
    }
  }

  Future<List<DeviceInfo>> listDevices() => _apiClient.listDevices();

  Future<void> revokeDevice(String deviceId) async {
    final isCurrent = _session?.deviceId == deviceId;
    await _apiClient.revokeDevice(deviceId);
    if (isCurrent) {
      await _clearLocalSession(notice: '当前设备已被吊销，请重新登录。');
    }
  }

  Future<void> logout() async {
    if (_session == null) return;
    try {
      await _apiClient.logout();
    } on ApiException {
      // Even if the token was already revoked remotely or network failed,
      // clear the local session so the user is returned to login.
    }
    await _clearLocalSession(notice: null);
  }

  Future<void> handleUnauthorized() async {
    if (_handlingUnauthorized || _session == null) return;
    _handlingUnauthorized = true;
    try {
      await _clearLocalSession(notice: '当前设备登录已失效，请重新登录。');
    } finally {
      _handlingUnauthorized = false;
    }
  }

  void clearNotice() {
    if (_notice == null) return;
    _notice = null;
    notifyListeners();
  }

  Future<void> _clearLocalSession({required String? notice}) async {
    await _store.clearSession();
    _session = null;
    _verifiedSession = null;
    _sessionError = null;
    _verifyingSession = false;
    _notice = notice;
    notifyListeners();
  }
}
