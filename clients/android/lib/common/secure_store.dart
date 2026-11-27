import 'dart:convert';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import '../models/auth_session.dart';

abstract class SecureStore {
  Future<AuthSession?> readSession();
  Future<void> writeSession(AuthSession session);
  Future<void> clearSession();

  Future<String?> readServerUrl();
  Future<void> writeServerUrl(String serverUrl);
}

class FlutterSecureStore implements SecureStore {
  FlutterSecureStore({FlutterSecureStorage? storage})
      : _storage = storage ?? const FlutterSecureStorage();

  final FlutterSecureStorage _storage;

  static const _sessionKey = 'assistant.auth.session.v1';
  static const _serverUrlKey = 'assistant.auth.server_url.v1';

  @override
  Future<AuthSession?> readSession() async {
    final raw = await _storage.read(key: _sessionKey);
    if (raw == null || raw.isEmpty) return null;
    try {
      final decoded = jsonDecode(raw);
      if (decoded is! Map<String, dynamic>) return null;
      return AuthSession.fromJson(decoded);
    } catch (_) {
      return null;
    }
  }

  @override
  Future<void> writeSession(AuthSession session) async {
    await _storage.write(
      key: _sessionKey,
      value: jsonEncode(session.toJson()),
    );
    await _storage.write(
      key: _serverUrlKey,
      value: session.serverUrl,
    );
  }

  @override
  Future<void> clearSession() async {
    await _storage.delete(key: _sessionKey);
  }

  @override
  Future<String?> readServerUrl() async {
    return _storage.read(key: _serverUrlKey);
  }

  @override
  Future<void> writeServerUrl(String serverUrl) async {
    await _storage.write(key: _serverUrlKey, value: serverUrl);
  }
}
