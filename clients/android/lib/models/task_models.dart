/// A scheduled job as exposed by GET /api/tasks.
class ScheduledTaskSummary {
  const ScheduledTaskSummary({
    required this.id,
    required this.title,
    required this.mode,
    required this.status,
    this.reminderText,
    this.nextRunAt,
    this.scheduleText,
    this.lastRunAt,
    this.lastStatus,
    this.lastReportText,
    this.updatedAt = 0,
    this.running = false,
  });

  final String id;
  final String title;

  /// 'direct_reminder' | 'agent_run'
  final String mode;

  /// 'active' | 'paused' | 'completed'
  final String status;
  final String? reminderText;
  final int? nextRunAt;
  final String? scheduleText;
  final int? lastRunAt;

  /// 'succeeded' | 'failed' | 'skipped'
  final String? lastStatus;
  final String? lastReportText;
  final int updatedAt;
  final bool running;

  bool get isRunning => running;
  bool get isActive => status == 'active';
  bool get isPaused => status == 'paused';
  bool get isCompleted => status == 'completed';
  bool get isDirectReminder => mode == 'direct_reminder';

  /// Display order: running, then active, paused and completed.
  int get statusRank {
    if (running) return 0;
    switch (status) {
      case 'active':
        return 1;
      case 'paused':
        return 2;
      default:
        return 3;
    }
  }

  factory ScheduledTaskSummary.fromJson(Map<String, dynamic> json) {
    return ScheduledTaskSummary(
      id: json['id'] as String? ?? '',
      title: json['title'] as String? ?? '定时任务',
      mode: json['mode'] as String? ?? 'agent_run',
      status: json['status'] as String? ?? 'active',
      reminderText: json['reminderText'] as String?,
      nextRunAt: (json['nextRunAt'] as num?)?.toInt(),
      scheduleText: json['scheduleText'] as String?,
      lastRunAt: (json['lastRunAt'] as num?)?.toInt(),
      lastStatus: json['lastStatus'] as String?,
      lastReportText: json['lastReportText'] as String?,
      updatedAt: (json['updatedAt'] as num?)?.toInt() ?? 0,
      running: json['running'] as bool? ?? false,
    );
  }
}

/// The task list envelope, including the account time zone and active limit.
class ScheduledTasksSnapshot {
  const ScheduledTasksSnapshot({
    required this.timeZone,
    required this.activeLimit,
    required this.jobs,
  });

  final String timeZone;
  final int activeLimit;
  final List<ScheduledTaskSummary> jobs;

  int get activeCount => jobs.where((job) => job.isActive).length;

  factory ScheduledTasksSnapshot.fromJson(Map<String, dynamic> json) {
    final rawJobs = json['jobs'];
    return ScheduledTasksSnapshot(
      timeZone: json['timeZone'] as String? ?? '',
      activeLimit: (json['activeLimit'] as num?)?.toInt() ?? 0,
      jobs: rawJobs is List
          ? rawJobs
                .whereType<Map<String, dynamic>>()
                .map(ScheduledTaskSummary.fromJson)
                .toList(growable: false)
          : const [],
    );
  }
}

/// One run of a scheduled job from GET /api/tasks/:id/runs.
class TaskRunSummary {
  const TaskRunSummary({
    required this.id,
    required this.jobId,
    required this.trigger,
    required this.status,
    required this.attempts,
    required this.startedAt,
    this.finishedAt,
    this.durationMs,
    this.errorSummary,
  });

  final String id;
  final String jobId;
  final String trigger;

  /// 'running' | 'succeeded' | 'failed' | 'skipped'
  final String status;
  final int attempts;
  final int startedAt;
  final int? finishedAt;
  final int? durationMs;
  final String? errorSummary;

  factory TaskRunSummary.fromJson(Map<String, dynamic> json) {
    return TaskRunSummary(
      id: json['id'] as String? ?? '',
      jobId: json['jobId'] as String? ?? '',
      trigger: json['trigger'] as String? ?? 'scheduled',
      status: json['status'] as String? ?? 'succeeded',
      attempts: (json['attempts'] as num?)?.toInt() ?? 0,
      startedAt: (json['startedAt'] as num?)?.toInt() ?? 0,
      finishedAt: (json['finishedAt'] as num?)?.toInt(),
      durationMs: (json['durationMs'] as num?)?.toInt(),
      errorSummary: json['errorSummary'] as String?,
    );
  }
}
