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

class PermissionStatus {
  const PermissionStatus({
    this.notificationsGranted = false,
    this.exactAlarmGranted = false,
    this.ignoringBatteryOptimizations = false,
  });

  final bool notificationsGranted;
  final bool exactAlarmGranted;
  final bool ignoringBatteryOptimizations;

  factory PermissionStatus.fromMap(Map<Object?, Object?> map) {
    return PermissionStatus(
      notificationsGranted: map['notificationsGranted'] as bool? ?? false,
      exactAlarmGranted: map['exactAlarmGranted'] as bool? ?? false,
      ignoringBatteryOptimizations:
          map['ignoringBatteryOptimizations'] as bool? ?? false,
    );
  }
}

class NativeBridge {
  const NativeBridge();

  static const MethodChannel _method =
      MethodChannel('top.liusolo.assistant/native');
  static const EventChannel _shareEvents =
      EventChannel('top.liusolo.assistant/share_events');
  static const EventChannel _notificationEvents =
      EventChannel('top.liusolo.assistant/notification_events');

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
      final raw = await _method
          .invokeMethod<Map<Object?, Object?>>('consumeInitialShare');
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
          .map(
            (event) =>
                IncomingSharePayload.fromMap(event as Map<Object?, Object?>),
          )
          .where((payload) => !payload.isEmpty);
    } on MissingPluginException {
      return const Stream.empty();
    }
  }

  Future<String?> consumeInitialNotificationThread() async {
    try {
      final raw = await _method
          .invokeMethod<String>('consumeInitialNotificationThread');
      final trimmed = raw?.trim() ?? '';
      return trimmed.isEmpty ? null : trimmed;
    } on MissingPluginException {
      return null;
    } on PlatformException {
      return null;
    }
  }

  Stream<String> notificationThreadStream() {
    try {
      return _notificationEvents
          .receiveBroadcastStream()
          .where((event) => event is String && event.trim().isNotEmpty)
          .map((event) => (event as String).trim());
    } on MissingPluginException {
      return const Stream.empty();
    }
  }

  Future<void> startPushService({
    required String serverUrl,
    required String token,
  }) async {
    try {
      await _method.invokeMethod<void>('startPushService', {
        'serverUrl': serverUrl,
        'token': token,
      });
    } on MissingPluginException {
      // Ignore in test environment.
    }
  }

  Future<void> stopPushService({bool clearCredentials = false}) async {
    try {
      await _method.invokeMethod<void>('stopPushService', {
        'clearCredentials': clearCredentials,
      });
    } on MissingPluginException {
      // Ignore in test environment.
    }
  }

  Future<void> syncAlarms(String alarmsJson) async {
    try {
      await _method.invokeMethod<void>('syncAlarms', {
        'alarmsJson': alarmsJson,
      });
    } on MissingPluginException {
      // Ignore in test environment.
    }
  }

  Future<void> cancelAllAlarms() async {
    try {
      await _method.invokeMethod<void>('cancelAllAlarms');
    } on MissingPluginException {
      // Ignore in test environment.
    }
  }

  Future<void> updateDndConfig({
    required bool enabled,
    required int startMinutes,
    required int endMinutes,
  }) async {
    try {
      await _method.invokeMethod<void>('updateDndConfig', {
        'enabled': enabled,
        'startMinutes': startMinutes,
        'endMinutes': endMinutes,
      });
    } on MissingPluginException {
      // Ignore in test environment.
    }
  }

  Future<PermissionStatus> getPermissionStatus() async {
    try {
      final raw = await _method
          .invokeMethod<Map<Object?, Object?>>('getPermissionStatus');
      if (raw == null) return const PermissionStatus();
      return PermissionStatus.fromMap(raw);
    } on MissingPluginException {
      return const PermissionStatus();
    } on PlatformException {
      return const PermissionStatus();
    }
  }

  Future<void> requestNotificationPermission() async {
    try {
      await _method.invokeMethod<void>('requestNotificationPermission');
    } on MissingPluginException {
      // Ignore in test environment.
    }
  }

  Future<void> openBatterySettings() async {
    try {
      await _method.invokeMethod<void>('openBatterySettings');
    } on MissingPluginException {
      // Ignore in test environment.
    }
  }

  Future<void> openAutoStartSettings() async {
    try {
      await _method.invokeMethod<void>('openAutoStartSettings');
    } on MissingPluginException {
      // Ignore in test environment.
    }
  }

  Future<void> openExactAlarmSettings() async {
    try {
      await _method.invokeMethod<void>('openExactAlarmSettings');
    } on MissingPluginException {
      // Ignore in test environment.
    }
  }

  Future<void> openNotificationSettings() async {
    try {
      await _method.invokeMethod<void>('openNotificationSettings');
    } on MissingPluginException {
      // Ignore in test environment.
    }
  }
}
