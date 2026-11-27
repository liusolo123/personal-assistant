import 'dart:math';

final _random = Random.secure();

String generateRequestToken() {
  final buffer = StringBuffer();
  for (var i = 0; i < 16; i++) {
    buffer.write(_random.nextInt(256).toRadixString(16).padLeft(2, '0'));
  }
  return buffer.toString();
}

String formatDurationMs(int milliseconds) {
  if (milliseconds < 60000) {
    return '用时 ${(milliseconds / 1000).toStringAsFixed(1)} 秒';
  }
  final totalSeconds = (milliseconds / 1000).round();
  final minutes = totalSeconds ~/ 60;
  final seconds = (totalSeconds % 60).toString().padLeft(2, '0');
  return '用时 $minutes 分 $seconds 秒';
}

String formatMessageTime(int epochMs) {
  if (epochMs <= 0) return '';
  final dt = DateTime.fromMillisecondsSinceEpoch(epochMs).toLocal();
  final now = DateTime.now();
  final hh = dt.hour.toString().padLeft(2, '0');
  final mm = dt.minute.toString().padLeft(2, '0');
  if (dt.year == now.year && dt.month == now.month && dt.day == now.day) {
    return '$hh:$mm';
  }
  return '${dt.month}/${dt.day} $hh:$mm';
}

String statusLabel(String status) {
  switch (status) {
    case 'received':
      return '已接收';
    case 'queued':
      return '排队中';
    case 'running':
      return '正在回复';
    case 'completed':
      return '已完成';
    case 'interrupted':
      return '已中断';
    case 'failed':
      return '回复失败';
    default:
      return status;
  }
}

String thinkingLevelLabel(String level) {
  switch (level) {
    case 'off':
      return '关闭';
    case 'minimal':
      return '极简';
    case 'low':
      return '低';
    case 'medium':
      return '中';
    case 'high':
      return '高';
    case 'xhigh':
      return '极高';
    case 'max':
      return '最大';
    default:
      return level;
  }
}
