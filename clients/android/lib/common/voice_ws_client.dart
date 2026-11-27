import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

class VoiceWsFrame {
  const VoiceWsFrame.text(this.text) : binary = null;
  const VoiceWsFrame.binary(this.binary) : text = null;

  final String? text;
  final Uint8List? binary;

  bool get isText => text != null;
  bool get isBinary => binary != null;
}

class VoiceWsConnectException implements Exception {
  const VoiceWsConnectException(
    this.message, {
    this.statusCode,
    this.code,
  });

  final String message;
  final int? statusCode;
  final String? code;

  @override
  String toString() => message;
}

abstract class VoiceWsConnection {
  Stream<VoiceWsFrame> get frames;
  Future<void> get done;
  int? get closeCode;
  String? get closeReason;

  void sendJson(Map<String, dynamic> payload);
  void sendBinary(Uint8List data);
  Future<void> close([int code = WebSocketStatus.normalClosure, String reason = '']);
}

typedef VoiceWsConnector = Future<VoiceWsConnection> Function({
  required Uri uri,
  required Map<String, String> headers,
});

class IoVoiceWsConnection implements VoiceWsConnection {
  IoVoiceWsConnection._(this._socket)
    : _controller = StreamController<VoiceWsFrame>.broadcast() {
    _socket.pingInterval = const Duration(seconds: 20);
    _subscription = _socket.listen(
      (dynamic data) {
        if (_controller.isClosed) return;
        if (data is String) {
          _controller.add(VoiceWsFrame.text(data));
        } else if (data is List<int>) {
          _controller.add(
            VoiceWsFrame.binary(
              data is Uint8List ? data : Uint8List.fromList(data),
            ),
          );
        }
      },
      onError: (Object error, StackTrace stackTrace) {
        if (!_controller.isClosed) {
          _controller.addError(error, stackTrace);
        }
      },
      onDone: () {
        if (!_controller.isClosed) {
          unawaited(_controller.close());
        }
      },
    );
  }

  final WebSocket _socket;
  final StreamController<VoiceWsFrame> _controller;
  late final StreamSubscription<dynamic> _subscription;

  static Future<VoiceWsConnection> connect({
    required Uri uri,
    required Map<String, String> headers,
  }) async {
    try {
      final socket = await WebSocket.connect(
        uri.toString(),
        headers: headers,
      ).timeout(const Duration(seconds: 12));
      return IoVoiceWsConnection._(socket);
    } on TimeoutException {
      throw const VoiceWsConnectException('语音连接超时，请检查网络状态。');
    } on WebSocketException catch (e) {
      throw _mapWebSocketException(e);
    } on SocketException catch (e) {
      throw VoiceWsConnectException('无法连接到语音服务：${e.message}');
    }
  }

  static VoiceWsConnectException _mapWebSocketException(WebSocketException e) {
    final msg = e.message;
    if (msg.contains('401')) {
      return const VoiceWsConnectException(
        '设备登录已失效，请重新登录。',
        statusCode: 401,
        code: 'unauthorized',
      );
    }
    if (msg.contains('409')) {
      return const VoiceWsConnectException(
        '当前已有进行中的语音通话，或该会话已归档。',
        statusCode: 409,
        code: 'conflict',
      );
    }
    if (msg.contains('503')) {
      return const VoiceWsConnectException(
        '服务端暂未启用语音通话功能。',
        statusCode: 503,
        code: 'voice_disabled',
      );
    }
    return VoiceWsConnectException('语音连接失败：$msg');
  }

  @override
  Stream<VoiceWsFrame> get frames => _controller.stream;

  @override
  Future<void> get done => _socket.done;

  @override
  int? get closeCode => _socket.closeCode;

  @override
  String? get closeReason => _socket.closeReason;

  @override
  void sendJson(Map<String, dynamic> payload) {
    if (_socket.readyState != WebSocket.open) return;
    _socket.add(jsonEncode(payload));
  }

  @override
  void sendBinary(Uint8List data) {
    if (_socket.readyState != WebSocket.open) return;
    _socket.add(data);
  }

  @override
  Future<void> close([
    int code = WebSocketStatus.normalClosure,
    String reason = '',
  ]) async {
    await _subscription.cancel();
    try {
      await _socket.close(code, reason);
    } catch (_) {
      // Ignore close errors when socket is already torn down.
    }
    if (!_controller.isClosed) {
      await _controller.close();
    }
  }
}
