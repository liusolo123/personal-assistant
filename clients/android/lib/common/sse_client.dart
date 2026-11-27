import 'dart:async';
import 'dart:convert';
import 'dart:io';

enum SseConnectionState {
  disconnected,
  connecting,
  connected,
  reconnecting,
}

class SseEvent {
  const SseEvent({
    this.id,
    required this.event,
    required this.data,
  });

  final String? id;
  final String event;
  final String data;
}

/// Stateful Server-Sent Events parser supporting LF/CRLF, comments/heartbeats,
/// multi-line data fields, `event:`, and `id:`.
class SseParser {
  SseParser({required this.onEvent, this.onHeartbeat});

  final void Function(SseEvent event) onEvent;
  final void Function()? onHeartbeat;

  String _pendingLine = '';
  bool _stripNextLf = false;
  String? _eventName;
  String? _lastId;
  final List<String> _dataLines = <String>[];

  String? get lastEventId => _lastId;

  void addText(String chunk) {
    var start = 0;
    for (var i = 0; i < chunk.length; i++) {
      final code = chunk.codeUnitAt(i);
      if (_stripNextLf) {
        _stripNextLf = false;
        if (code == 0x0A) {
          start = i + 1;
          continue;
        }
      }
      if (code == 0x0A || code == 0x0D) {
        final line = _pendingLine + chunk.substring(start, i);
        _pendingLine = '';
        if (code == 0x0D) {
          _stripNextLf = true;
        }
        start = i + 1;
        _processLine(line);
      }
    }
    if (start < chunk.length) {
      _pendingLine += chunk.substring(start);
    }
  }

  void resetPendingFrame() {
    _pendingLine = '';
    _stripNextLf = false;
    _eventName = null;
    _dataLines.clear();
  }

  void _processLine(String line) {
    if (line.isEmpty) {
      _dispatch();
      return;
    }
    if (line.startsWith(':')) {
      onHeartbeat?.call();
      return;
    }
    final colonIndex = line.indexOf(':');
    final String field;
    final String value;
    if (colonIndex == -1) {
      field = line;
      value = '';
    } else {
      field = line.substring(0, colonIndex);
      final rawValue = line.substring(colonIndex + 1);
      value = rawValue.startsWith(' ') ? rawValue.substring(1) : rawValue;
    }

    switch (field) {
      case 'event':
        _eventName = value;
      case 'data':
        _dataLines.add(value);
      case 'id':
        if (!value.contains('\u0000')) {
          _lastId = value;
        }
      default:
        break;
    }
  }

  void _dispatch() {
    if (_dataLines.isEmpty) {
      _eventName = null;
      return;
    }
    final event = SseEvent(
      id: _lastId,
      event: (_eventName == null || _eventName!.isEmpty)
          ? 'message'
          : _eventName!,
      data: _dataLines.join('\n'),
    );
    _eventName = null;
    _dataLines.clear();
    onEvent(event);
  }
}

class SseClient {
  SseClient({
    required this.uriProvider,
    required this.headersProvider,
    required this.onEvent,
    this.onStateChange,
    this.onUnauthorized,
    this.initialLastEventId,
    this.initialBackoff = const Duration(seconds: 1),
    this.maxBackoff = const Duration(seconds: 30),
    this.connectionTimeout = const Duration(seconds: 15),
    HttpClient Function()? httpClientFactory,
  }) : _httpClientFactory = httpClientFactory ?? HttpClient.new,
       _lastEventId = initialLastEventId;

  final Uri Function() uriProvider;
  final Map<String, String> Function() headersProvider;
  final void Function(SseEvent event) onEvent;
  final void Function(SseConnectionState state)? onStateChange;
  final Future<void> Function()? onUnauthorized;
  final String? initialLastEventId;
  final Duration initialBackoff;
  final Duration maxBackoff;
  final Duration connectionTimeout;
  final HttpClient Function() _httpClientFactory;

  bool _closed = false;
  bool _started = false;
  String? _lastEventId;
  Duration _currentBackoff = Duration.zero;
  Timer? _reconnectTimer;
  HttpClient? _activeHttpClient;
  StreamSubscription<String>? _subscription;
  SseConnectionState _state = SseConnectionState.disconnected;

  SseConnectionState get state => _state;
  String? get lastEventId => _lastEventId;

  void start() {
    if (_closed || _started) return;
    _started = true;
    _currentBackoff = initialBackoff;
    unawaited(_connect());
  }

  Future<void> close() async {
    if (_closed) return;
    _closed = true;
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
    final sub = _subscription;
    _subscription = null;
    if (sub != null) {
      await sub.cancel();
    }
    _activeHttpClient?.close(force: true);
    _activeHttpClient = null;
    _setState(SseConnectionState.disconnected);
  }

  void _setState(SseConnectionState next) {
    if (_state == next) return;
    _state = next;
    onStateChange?.call(next);
  }

  Future<void> _connect() async {
    if (_closed) return;
    _setState(
      _state == SseConnectionState.disconnected
          ? SseConnectionState.connecting
          : SseConnectionState.reconnecting,
    );

    final client = _httpClientFactory();
    client.connectionTimeout = connectionTimeout;
    _activeHttpClient = client;

    try {
      final request = await client.getUrl(uriProvider());
      request.headers.set(HttpHeaders.acceptHeader, 'text/event-stream');
      request.headers.set(HttpHeaders.cacheControlHeader, 'no-cache');
      final customHeaders = headersProvider();
      for (final entry in customHeaders.entries) {
        request.headers.set(entry.key, entry.value);
      }
      final cursor = _lastEventId;
      if (cursor != null && cursor.isNotEmpty) {
        request.headers.set('Last-Event-ID', cursor);
      }

      final response = await request.close();
      if (_closed) {
        client.close(force: true);
        return;
      }

      if (response.statusCode == HttpStatus.unauthorized) {
        client.close(force: true);
        _activeHttpClient = null;
        _closed = true;
        _setState(SseConnectionState.disconnected);
        await onUnauthorized?.call();
        return;
      }

      if (response.statusCode != HttpStatus.ok) {
        client.close(force: true);
        _activeHttpClient = null;
        _scheduleReconnect();
        return;
      }

      _currentBackoff = initialBackoff;
      _setState(SseConnectionState.connected);

      final parser = SseParser(
        onEvent: (event) {
          if (event.id != null && event.id!.isNotEmpty) {
            _lastEventId = event.id;
          }
          if (!_closed) {
            onEvent(event);
          }
        },
      );

      final completer = Completer<void>();
      _subscription = response
          .transform(const Utf8Decoder(allowMalformed: true))
          .listen(
            parser.addText,
            onError: (_) {
              if (!completer.isCompleted) completer.complete();
            },
            onDone: () {
              if (!completer.isCompleted) completer.complete();
            },
            cancelOnError: true,
          );

      await completer.future;
    } catch (_) {
      // Network error or forced close during shutdown.
    } finally {
      _subscription = null;
      if (_activeHttpClient == client) {
        _activeHttpClient = null;
      }
      client.close(force: true);
    }

    if (!_closed) {
      _scheduleReconnect();
    }
  }

  void _scheduleReconnect() {
    if (_closed) return;
    _setState(SseConnectionState.reconnecting);
    final delay = _currentBackoff;
    final doubled = Duration(milliseconds: delay.inMilliseconds * 2);
    _currentBackoff = doubled > maxBackoff ? maxBackoff : doubled;
    _reconnectTimer?.cancel();
    _reconnectTimer = Timer(delay, () {
      if (!_closed) {
        unawaited(_connect());
      }
    });
  }
}
