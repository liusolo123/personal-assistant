import 'package:assistant/common/alarm_mirror.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('AlarmMirror', () {
    test('builds alarm payloads only for active future tasks', () {
      const now = 1764200000000;
      final payloads = AlarmMirror.buildAlarmPayloads(
        const [
          ScheduledTaskSummary(
            id: 'job-1',
            title: '喝水提醒',
            mode: 'direct_reminder',
            status: 'active',
            reminderText: '该喝水了',
            nextRunAt: now + 60000,
          ),
          ScheduledTaskSummary(
            id: 'job-2',
            title: '已暂停任务',
            mode: 'direct_reminder',
            status: 'paused',
            reminderText: '不该触发',
            nextRunAt: now + 60000,
          ),
          ScheduledTaskSummary(
            id: 'job-3',
            title: '已过期任务',
            mode: 'agent_run',
            status: 'active',
            nextRunAt: now - 5000,
          ),
          ScheduledTaskSummary(
            id: 'job-4',
            title: 'AI 周报',
            mode: 'agent_run',
            status: 'active',
            nextRunAt: now + 120000,
          ),
        ],
        nowMs: now,
      );

      expect(payloads, hasLength(2));
      expect(payloads[0]['jobId'], 'job-1');
      expect(payloads[0]['body'], '该喝水了');
      expect(payloads[1]['jobId'], 'job-4');
      expect(payloads[1]['threadId'], 'main');
    });

    test('evaluates overnight and same-day DND windows accurately', () {
      // Overnight 23:00 -> 07:00
      expect(
        AlarmMirror.isInDndWindow(
          enabled: true,
          startMinutes: 23 * 60,
          endMinutes: 7 * 60,
          now: DateTime(2026, 11, 27, 23, 30),
        ),
        isTrue,
      );
      expect(
        AlarmMirror.isInDndWindow(
          enabled: true,
          startMinutes: 23 * 60,
          endMinutes: 7 * 60,
          now: DateTime(2026, 11, 27, 6, 59),
        ),
        isTrue,
      );
      expect(
        AlarmMirror.isInDndWindow(
          enabled: true,
          startMinutes: 23 * 60,
          endMinutes: 7 * 60,
          now: DateTime(2026, 11, 27, 12, 0),
        ),
        isFalse,
      );

      // Same-day 13:00 -> 14:30
      expect(
        AlarmMirror.isInDndWindow(
          enabled: true,
          startMinutes: 13 * 60,
          endMinutes: 14 * 60 + 30,
          now: DateTime(2026, 11, 27, 13, 45),
        ),
        isTrue,
      );
      expect(
        AlarmMirror.isInDndWindow(
          enabled: false,
          startMinutes: 13 * 60,
          endMinutes: 14 * 60 + 30,
          now: DateTime(2026, 11, 27, 13, 45),
        ),
        isFalse,
      );
    });
  });
}
