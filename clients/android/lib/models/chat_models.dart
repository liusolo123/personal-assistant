import 'thread_models.dart';

class ReplyPart {
  const ReplyPart({
    required this.id,
    required this.text,
  });

  final String id;
  final String text;

  factory ReplyPart.fromJson(Map<String, dynamic> json) {
    return ReplyPart(
      id: json['id'] as String? ?? '',
      text: json['text'] as String? ?? '',
    );
  }

  Map<String, dynamic> toJson() => {'id': id, 'text': text};
}

class InsertionItem {
  const InsertionItem({
    this.insertId,
    required this.text,
    required this.status,
    this.afterReplies,
  });

  final String? insertId;
  final String text;
  final String status; // 'pending' | 'delivered' | 'interrupted'
  final int? afterReplies;

  factory InsertionItem.fromJson(Map<String, dynamic> json) {
    return InsertionItem(
      insertId: json['insertId'] as String?,
      text: json['text'] as String? ?? '',
      status: json['status'] as String? ?? 'delivered',
      afterReplies: (json['afterReplies'] as num?)?.toInt(),
    );
  }

  Map<String, dynamic> toJson() => {
    if (insertId != null) 'insertId': insertId,
    'text': text,
    'status': status,
    'afterReplies': afterReplies,
  };
}

class HistoryAttachment {
  const HistoryAttachment({
    required this.id,
    required this.name,
    required this.format,
    required this.size,
    this.deleted = false,
  });

  final String id;
  final String name;
  final String format;
  final int size;
  final bool deleted;

  HistoryAttachment copyWith({bool? deleted}) {
    return HistoryAttachment(
      id: id,
      name: name,
      format: format,
      size: size,
      deleted: deleted ?? this.deleted,
    );
  }

  factory HistoryAttachment.fromJson(Map<String, dynamic> json) {
    return HistoryAttachment(
      id: json['id'] as String,
      name: json['name'] as String? ?? '附件',
      format: json['format'] as String? ?? '',
      size: (json['size'] as num?)?.toInt() ?? 0,
      deleted: json['deleted'] as bool? ?? false,
    );
  }

  Map<String, dynamic> toJson() => {
    'id': id,
    'name': name,
    'format': format,
    'size': size,
    'deleted': deleted,
  };
}

class OutputFileItem {
  const OutputFileItem({
    required this.id,
    required this.name,
    required this.format,
    required this.size,
    this.deleted = false,
  });

  final String id;
  final String name;
  final String format;
  final int size;
  final bool deleted;

  OutputFileItem copyWith({bool? deleted}) {
    return OutputFileItem(
      id: id,
      name: name,
      format: format,
      size: size,
      deleted: deleted ?? this.deleted,
    );
  }

  factory OutputFileItem.fromJson(Map<String, dynamic> json) {
    return OutputFileItem(
      id: json['id'] as String,
      name: json['name'] as String? ?? '产出文件',
      format: json['format'] as String? ?? 'md',
      size: (json['size'] as num?)?.toInt() ?? 0,
      deleted: json['deleted'] as bool? ?? false,
    );
  }

  Map<String, dynamic> toJson() => {
    'id': id,
    'name': name,
    'format': format,
    'size': size,
    'deleted': deleted,
  };
}

class ProactiveMessageMeta {
  const ProactiveMessageMeta({
    required this.kind,
    required this.jobId,
    required this.jobTitle,
    required this.runId,
  });

  final String kind;
  final String jobId;
  final String jobTitle;
  final String runId;

  String get badgeLabel {
    switch (kind) {
      case 'manual_test_run':
        return '手动试跑 · $jobTitle';
      case 'direct_reminder':
        return '定时提醒 · $jobTitle';
      case 'scheduled_failure':
        return '任务失败 · $jobTitle';
      default:
        return '定时任务 · $jobTitle';
    }
  }

  factory ProactiveMessageMeta.fromJson(Map<String, dynamic> json) {
    return ProactiveMessageMeta(
      kind: json['kind'] as String? ?? 'scheduled_report',
      jobId: json['jobId'] as String? ?? '',
      jobTitle: json['jobTitle'] as String? ?? '定时任务',
      runId: json['runId'] as String? ?? '',
    );
  }

  Map<String, dynamic> toJson() => {
    'kind': kind,
    'jobId': jobId,
    'jobTitle': jobTitle,
    'runId': runId,
  };
}

class ChatRequest {
  const ChatRequest({
    this.seq,
    required this.requestId,
    required this.status,
    required this.receivedAt,
    this.durationMs,
    this.modelName,
    this.errorCode,
    this.errorSummary,
    this.proactive,
    this.displayKind,
    this.userText,
    this.replies = const [],
    this.insertions = const [],
    this.attachments = const [],
    this.outputs = const [],
  });

  final int? seq;
  final String requestId;
  final String status;
  final int receivedAt;
  final int? durationMs;
  final String? modelName;
  final String? errorCode;
  final String? errorSummary;
  final ProactiveMessageMeta? proactive;

  /// Marks a turn the assistant wrote itself with no user message, such as the
  /// one-time persona onboarding guide.
  final String? displayKind;
  final String? userText;
  final List<ReplyPart> replies;
  final List<InsertionItem> insertions;
  final List<HistoryAttachment> attachments;
  final List<OutputFileItem> outputs;

  bool get isProactive => proactive != null;
  bool get isPersonaOnboarding => displayKind == 'persona_onboarding';
  bool get isQueued => status == 'queued';
  bool get isRunning => status == 'running';
  bool get isResendable =>
      !isProactive && (status == 'failed' || status == 'interrupted');

  String get combinedReplyText =>
      replies.map((r) => r.text).where((t) => t.isNotEmpty).join('\n\n');

  ChatRequest copyWith({
    List<HistoryAttachment>? attachments,
    List<OutputFileItem>? outputs,
  }) {
    return ChatRequest(
      seq: seq,
      requestId: requestId,
      status: status,
      receivedAt: receivedAt,
      durationMs: durationMs,
      modelName: modelName,
      errorCode: errorCode,
      errorSummary: errorSummary,
      proactive: proactive,
      displayKind: displayKind,
      userText: userText,
      replies: replies,
      insertions: insertions,
      attachments: attachments ?? this.attachments,
      outputs: outputs ?? this.outputs,
    );
  }

  factory ChatRequest.fromJson(Map<String, dynamic> json) {
    final userObj = json['user'];
    final userText =
        userObj is Map<String, dynamic> ? userObj['text'] as String? : null;
    final rawReplies = json['replies'];
    final rawInsertions = json['insertions'];
    final rawAttachments = json['attachments'];
    final rawOutputs = json['outputs'];
    final rawProactive = json['proactive'];

    return ChatRequest(
      seq: (json['seq'] as num?)?.toInt(),
      requestId: json['requestId'] as String,
      status: json['status'] as String? ?? 'completed',
      receivedAt: (json['receivedAt'] as num?)?.toInt() ?? 0,
      durationMs: (json['durationMs'] as num?)?.toInt(),
      modelName: json['modelName'] as String?,
      errorCode: json['errorCode'] as String?,
      errorSummary: json['errorSummary'] as String?,
      proactive: rawProactive is Map<String, dynamic>
          ? ProactiveMessageMeta.fromJson(rawProactive)
          : null,
      displayKind: json['displayKind'] as String?,
      userText: userText,
      replies: rawReplies is List
          ? rawReplies
              .whereType<Map<String, dynamic>>()
              .map(ReplyPart.fromJson)
              .toList(growable: false)
          : const [],
      insertions: rawInsertions is List
          ? rawInsertions
              .whereType<Map<String, dynamic>>()
              .map(InsertionItem.fromJson)
              .toList(growable: false)
          : const [],
      attachments: rawAttachments is List
          ? rawAttachments
              .whereType<Map<String, dynamic>>()
              .map(HistoryAttachment.fromJson)
              .toList(growable: false)
          : const [],
      outputs: rawOutputs is List
          ? rawOutputs
              .whereType<Map<String, dynamic>>()
              .map(OutputFileItem.fromJson)
              .toList(growable: false)
          : const [],
    );
  }

  Map<String, dynamic> toJson() => {
    if (seq != null) 'seq': seq,
    'requestId': requestId,
    'status': status,
    'receivedAt': receivedAt,
    if (durationMs != null) 'durationMs': durationMs,
    if (modelName != null) 'modelName': modelName,
    if (errorCode != null) 'errorCode': errorCode,
    if (errorSummary != null) 'errorSummary': errorSummary,
    if (proactive != null) 'proactive': proactive!.toJson(),
    if (displayKind != null) 'displayKind': displayKind,
    'user': {'text': userText},
    'replies': replies.map((r) => r.toJson()).toList(growable: false),
    if (insertions.isNotEmpty)
      'insertions': insertions.map((i) => i.toJson()).toList(growable: false),
    if (attachments.isNotEmpty)
      'attachments': attachments.map((a) => a.toJson()).toList(growable: false),
    if (outputs.isNotEmpty)
      'outputs': outputs.map((o) => o.toJson()).toList(growable: false),
  };
}

class LiveDraft {
  const LiveDraft({
    required this.requestId,
    required this.text,
  });

  final String requestId;
  final String text;

  factory LiveDraft.fromJson(Map<String, dynamic> json) {
    return LiveDraft(
      requestId: json['requestId'] as String,
      text: json['text'] as String? ?? '',
    );
  }
}

class LiveActivity {
  const LiveActivity({
    required this.requestId,
    required this.label,
  });

  final String requestId;
  final String label;

  factory LiveActivity.fromJson(Map<String, dynamic> json) {
    return LiveActivity(
      requestId: json['requestId'] as String,
      label: json['label'] as String? ?? '',
    );
  }
}

class ThreadSnapshot {
  const ThreadSnapshot({
    required this.requests,
    this.hasMore = false,
    this.oldestSeq,
    this.draft,
    this.activity,
    this.stopping,
    this.insertionTarget,
    this.modelSelection,
  });

  final List<ChatRequest> requests;
  final bool hasMore;
  final int? oldestSeq;
  final LiveDraft? draft;
  final LiveActivity? activity;
  final String? stopping;
  final String? insertionTarget;
  final ThreadModelSelection? modelSelection;

  factory ThreadSnapshot.fromJson(Map<String, dynamic> json) {
    final rawRequests = json['requests'];
    final rawDraft = json['draft'];
    final rawActivity = json['activity'];
    final rawSelection = json['modelSelection'];
    return ThreadSnapshot(
      requests: rawRequests is List
          ? rawRequests
              .whereType<Map<String, dynamic>>()
              .map(ChatRequest.fromJson)
              .toList(growable: false)
          : const [],
      hasMore: json['hasMore'] as bool? ?? false,
      oldestSeq: (json['oldestSeq'] as num?)?.toInt(),
      draft: rawDraft is Map<String, dynamic>
          ? LiveDraft.fromJson(rawDraft)
          : null,
      activity: rawActivity is Map<String, dynamic>
          ? LiveActivity.fromJson(rawActivity)
          : null,
      stopping: json['stopping'] as String?,
      insertionTarget: json['insertionTarget'] as String?,
      modelSelection: rawSelection is Map<String, dynamic>
          ? ThreadModelSelection.fromJson(rawSelection)
          : null,
    );
  }
}
