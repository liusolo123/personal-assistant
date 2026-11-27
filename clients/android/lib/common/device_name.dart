import 'package:flutter/services.dart';

import 'app_config.dart';

class DeviceNameProvider {
  const DeviceNameProvider();

  static const MethodChannel _channel =
      MethodChannel('top.liusolo.assistant/device');

  Future<String> getDeviceName() async {
    try {
      final result = await _channel.invokeMethod<String>('getDeviceName');
      final trimmed = result?.trim() ?? '';
      if (trimmed.isNotEmpty) {
        return trimmed.length > AppConfig.maxDeviceNameLength
            ? trimmed.substring(0, AppConfig.maxDeviceNameLength)
            : trimmed;
      }
    } on MissingPluginException {
      // Non-Android or test environment without platform channel registered.
    } on PlatformException {
      // Fall back to default label if platform query fails.
    }
    return 'Android 设备';
  }
}
