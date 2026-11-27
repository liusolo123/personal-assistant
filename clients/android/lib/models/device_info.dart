class DeviceInfo {
  const DeviceInfo({
    required this.id,
    required this.deviceName,
    required this.platform,
    required this.createdAt,
    required this.lastSeenAt,
    this.current = false,
  });

  final String id;
  final String deviceName;
  final String platform;
  final int createdAt;
  final int lastSeenAt;
  final bool current;

  DateTime get createdDateTime =>
      DateTime.fromMillisecondsSinceEpoch(createdAt);

  DateTime get lastSeenDateTime =>
      DateTime.fromMillisecondsSinceEpoch(lastSeenAt);

  String get platformLabel {
    switch (platform) {
      case 'android':
        return 'Android';
      case 'ios':
        return 'iOS';
      case 'macos':
        return 'macOS';
      default:
        return '其他';
    }
  }

  factory DeviceInfo.fromJson(Map<String, dynamic> json) {
    return DeviceInfo(
      id: json['id'] as String,
      deviceName: json['deviceName'] as String,
      platform: json['platform'] as String? ?? 'other',
      createdAt: (json['createdAt'] as num).toInt(),
      lastSeenAt: (json['lastSeenAt'] as num).toInt(),
      current: json['current'] as bool? ?? false,
    );
  }

  Map<String, dynamic> toJson() => {
        'id': id,
        'deviceName': deviceName,
        'platform': platform,
        'createdAt': createdAt,
        'lastSeenAt': lastSeenAt,
        'current': current,
      };
}
