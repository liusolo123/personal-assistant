class AppConfig {
  const AppConfig._();

  static const String defaultServerUrl = 'https://chat.liusolo.top';
  static const String clientPlatform = 'android';
  static const String mainThreadId = 'main';
  static const int maxDeviceNameLength = 64;

  static String normalizeServerUrl(String raw) {
    var trimmed = raw.trim();
    while (trimmed.endsWith('/')) {
      trimmed = trimmed.substring(0, trimmed.length - 1);
    }
    return trimmed;
  }

  static String? validateServerUrl(String raw) {
    final normalized = normalizeServerUrl(raw);
    if (normalized.isEmpty) {
      return '请输入服务地址';
    }
    final uri = Uri.tryParse(normalized);
    if (uri == null || !uri.hasScheme || uri.host.isEmpty) {
      return '请输入有效的 http:// 或 https:// 地址';
    }
    if (uri.scheme != 'https' && uri.scheme != 'http') {
      return '服务地址仅支持 http:// 或 https://';
    }
    return null;
  }
}
