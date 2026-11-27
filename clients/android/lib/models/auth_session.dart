import 'device_info.dart';

class AuthSession {
  const AuthSession({
    required this.serverUrl,
    required this.token,
    required this.username,
    required this.deviceId,
    required this.deviceName,
  });

  final String serverUrl;
  final String token;
  final String username;
  final String deviceId;
  final String deviceName;

  factory AuthSession.fromJson(Map<String, dynamic> json) {
    return AuthSession(
      serverUrl: json['serverUrl'] as String,
      token: json['token'] as String,
      username: json['username'] as String,
      deviceId: json['deviceId'] as String,
      deviceName: json['deviceName'] as String,
    );
  }

  Map<String, dynamic> toJson() => {
        'serverUrl': serverUrl,
        'token': token,
        'username': username,
        'deviceId': deviceId,
        'deviceName': deviceName,
      };
}

class LoginResponse {
  const LoginResponse({
    required this.token,
    required this.username,
    required this.device,
  });

  final String token;
  final String username;
  final DeviceInfo device;

  factory LoginResponse.fromJson(Map<String, dynamic> json) {
    return LoginResponse(
      token: json['token'] as String,
      username: json['username'] as String,
      device: DeviceInfo.fromJson(json['device'] as Map<String, dynamic>),
    );
  }
}

class ClientSessionInfo {
  const ClientSessionInfo({
    required this.username,
    required this.isAdmin,
    required this.deviceId,
  });

  final String username;
  final bool isAdmin;
  final String deviceId;

  factory ClientSessionInfo.fromJson(Map<String, dynamic> json) {
    return ClientSessionInfo(
      username: json['username'] as String,
      isAdmin: json['isAdmin'] as bool? ?? false,
      deviceId: json['deviceId'] as String,
    );
  }

  Map<String, dynamic> toJson() => {
        'username': username,
        'isAdmin': isAdmin,
        'deviceId': deviceId,
      };
}
