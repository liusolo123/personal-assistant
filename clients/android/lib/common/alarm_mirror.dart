import 'dart:convert';

import '../models/task_models.dart';
import 'api_client.dart';
import 'native_bridge.dart';

export '../models/task_models.dart';

class AlarmMirror {
  const AlarmMirror({
    required this.api,
    this.nativeBridge = const NativeBridge(),
  });

  final ApiClient api;
  final NativeBridge nativeBridge;

  static List<Map<String, dynamic>> buildAlarmPayloads(
    List<ScheduledTaskSummary> tasks, {
    required int nowMs,
  }) {
    final result = <Map<String, dynamic>>[];
    for (final task in tasks) {
      if (task.status != 'active') continue;
      final nextRunAt = task.nextRunAt;
      if (nextRunAt == null || nextRunAt <= nowMs + 1000) continue;
      final body = task.mode == 'direct_reminder'
          ? (task.reminderText?.trim().isNotEmpty == true
                ? task.reminderText!.trim()
                : task.title)
          : '定时任务「${task.title}」已到执行时间，稍后可在主会话查看汇报。';
      result.add({
        'jobId': task.id,
        'title': task.mode == 'direct_reminder'
            ? '定时提醒 · ${task.title}'
            : '定时任务 · ${task.title}',
        'body': body,
        'threadId': 'main',
        'scheduledAt': nextRunAt,
      });
    }
    return result;
  }

  static bool isInDndWindow({
    required bool enabled,
    required int startMinutes,
    required int endMinutes,
    required DateTime now,
  }) {
    if (!enabled || startMinutes == endMinutes) return false;
    final current = now.hour * 60 + now.minute;
    if (startMinutes < endMinutes) {
      return current >= startMinutes && current < endMinutes;
    }
    return current >= startMinutes || current < endMinutes;
  }

  Future<int> syncNow() async {
    final snapshot = await api.listTasks();
    final payloads = buildAlarmPayloads(
      snapshot.jobs,
      nowMs: DateTime.now().millisecondsSinceEpoch,
    );
    await nativeBridge.syncAlarms(jsonEncode(payloads));
    return payloads.length;
  }

  Future<void> clearAll() => nativeBridge.cancelAllAlarms();
}
