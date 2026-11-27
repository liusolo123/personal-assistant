import 'package:flutter/services.dart';

class SharedFileItem {
  const SharedFileItem({
    required this.path,
    required this.name,
    required this.size,
    required this.mimeType,
  });

  final String path;
  final String name;
  final int size;
  final String mimeType;

  factory SharedFileItem.fromMap(Map<Object?, Object?> map) {
    return SharedFileItem(
      path: map['path'] as String? ?? '',
      name: map['name'] as String? ?? 'shared_file',
      size: (map['size'] as num?)?.toInt() ?? 0,
      mimeType: map['mimeType'] as String? ?? '',
    );
  }
}

class IncomingSharePayload {
  const IncomingSharePayload({
    this.text,
    this.files = const [],
  });

  final String? text;
  final List<SharedFileItem> files;

  bool get isEmpty =>
      (text == null || text!.trim().isEmpty) && files.isEmpty;

  factory IncomingSharePayload.fromMap(Map<Object?, Object?> map) {
    final rawFiles = map['files'];
    final files = rawFiles is List
        ? rawFiles
            .whereType<Map<Object?, Object?>>()
            .map(SharedFileItem.fromMap)
            .where((f) => f.path.isNotEmpty)
            .toList(growable: false)
        : const <SharedFileItem>[];
    return IncomingSharePayload(
      text: map['text'] as String?,
      files: files,
    );
  }
}

class NativeBridge {
  const NativeBridge();

  static const MethodChannel _method =
      MethodChannel('top.liusolo.assistant/native');
  static const EventChannel _shareEvents =
      EventChannel('top.liusolo.assistant/share_events');

  Future<void> openFile({
    required String path,
    required String mimeType,
  }) async {
    await _method.invokeMethod<void>('openFile', {
      'path': path,
      'mimeType': mimeType,
    });
  }

  Future<void> shareFile({
    required String path,
    required String mimeType,
    String title = '分享文件',
  }) async {
    await _method.invokeMethod<void>('shareFile', {
      'path': path,
      'mimeType': mimeType,
      'title': title,
    });
  }

  Future<IncomingSharePayload?> consumeInitialShare() async {
    try {
      final raw =
          await _method.invokeMethod<Map<Object?, Object?>>('consumeInitialShare');
      if (raw == null) return null;
      final payload = IncomingSharePayload.fromMap(raw);
      return payload.isEmpty ? null : payload;
    } on MissingPluginException {
      return null;
    } on PlatformException {
      return null;
    }
  }

  Stream<IncomingSharePayload> shareStream() {
    try {
      return _shareEvents
          .receiveBroadcastStream()
          .where((event) => event is Map<Object?, Object?>)
          .map((event) =>
              IncomingSharePayload.fromMap(event as Map<Object?, Object?>))
          .where((payload) => !payload.isEmpty);
    } on MissingPluginException {
      return const Stream.empty();
    }
  }
}
