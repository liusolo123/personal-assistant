class ThreadRow {
  const ThreadRow({
    required this.id,
    required this.title,
    required this.state,
    this.sourceId,
    this.requestId,
    this.busy = false,
    this.updatedAt = 0,
  });

  final String id;
  final String title;
  final String state; // 'active' | 'archived' | 'proposed'
  final String? sourceId;
  final String? requestId;
  final bool busy;
  final int updatedAt;

  bool get isMain => id == 'main';
  bool get isArchived => state == 'archived';
  bool get isProposed => state == 'proposed';
  bool get isActive => state == 'active';

  factory ThreadRow.fromJson(Map<String, dynamic> json) {
    return ThreadRow(
      id: json['id'] as String,
      title: json['title'] as String? ?? '未命名会话',
      state: json['state'] as String? ?? 'active',
      sourceId: json['sourceId'] as String?,
      requestId: json['requestId'] as String?,
      busy: json['busy'] as bool? ?? false,
      updatedAt: (json['updatedAt'] as num?)?.toInt() ?? 0,
    );
  }

  Map<String, dynamic> toJson() => {
    'id': id,
    'title': title,
    'state': state,
    if (sourceId != null) 'sourceId': sourceId,
    if (requestId != null) 'requestId': requestId,
    'busy': busy,
    'updatedAt': updatedAt,
  };
}

class PublicModelOption {
  const PublicModelOption({
    required this.modelKey,
    required this.displayName,
    required this.supportsImages,
    required this.reasoning,
    required this.supportedThinkingLevels,
    required this.defaultThinkingLevel,
    required this.isDefault,
  });

  final String modelKey;
  final String displayName;
  final bool supportsImages;
  final bool reasoning;
  final List<String> supportedThinkingLevels;
  final String defaultThinkingLevel;
  final bool isDefault;

  factory PublicModelOption.fromJson(Map<String, dynamic> json) {
    final rawLevels = json['supportedThinkingLevels'];
    final levels = rawLevels is List
        ? rawLevels.whereType<String>().toList(growable: false)
        : const <String>['off'];
    return PublicModelOption(
      modelKey: json['modelKey'] as String,
      displayName: json['displayName'] as String? ?? json['modelKey'] as String,
      supportsImages: json['supportsImages'] as bool? ?? false,
      reasoning: json['reasoning'] as bool? ?? false,
      supportedThinkingLevels: levels.isEmpty ? const ['off'] : levels,
      defaultThinkingLevel: json['defaultThinkingLevel'] as String? ?? 'off',
      isDefault: json['isDefault'] as bool? ?? false,
    );
  }

  Map<String, dynamic> toJson() => {
    'modelKey': modelKey,
    'displayName': displayName,
    'supportsImages': supportsImages,
    'reasoning': reasoning,
    'supportedThinkingLevels': supportedThinkingLevels,
    'defaultThinkingLevel': defaultThinkingLevel,
    'isDefault': isDefault,
  };
}

class PublicModelsState {
  const PublicModelsState({
    this.defaultModelKey,
    this.models = const [],
  });

  final String? defaultModelKey;
  final List<PublicModelOption> models;

  PublicModelOption? findModel(String? modelKey) {
    if (modelKey == null) return null;
    for (final m in models) {
      if (m.modelKey == modelKey) return m;
    }
    return null;
  }

  factory PublicModelsState.fromJson(Map<String, dynamic> json) {
    final rawModels = json['models'];
    final list = rawModels is List
        ? rawModels
            .whereType<Map<String, dynamic>>()
            .map(PublicModelOption.fromJson)
            .toList(growable: false)
        : const <PublicModelOption>[];
    return PublicModelsState(
      defaultModelKey: json['defaultModelKey'] as String?,
      models: list,
    );
  }

  Map<String, dynamic> toJson() => {
    'defaultModelKey': defaultModelKey,
    'models': models.map((m) => m.toJson()).toList(growable: false),
  };
}

class ThreadModelSelection {
  const ThreadModelSelection({
    this.selectedModelKey,
    this.selectedThinkingLevel,
    this.effectiveModelKey,
    this.effectiveThinkingLevel = 'off',
    this.fallbackApplied = false,
  });

  final String? selectedModelKey;
  final String? selectedThinkingLevel;
  final String? effectiveModelKey;
  final String effectiveThinkingLevel;
  final bool fallbackApplied;

  factory ThreadModelSelection.fromJson(Map<String, dynamic> json) {
    return ThreadModelSelection(
      selectedModelKey: json['selectedModelKey'] as String?,
      selectedThinkingLevel: json['selectedThinkingLevel'] as String?,
      effectiveModelKey: json['effectiveModelKey'] as String?,
      effectiveThinkingLevel:
          json['effectiveThinkingLevel'] as String? ?? 'off',
      fallbackApplied: json['fallbackApplied'] as bool? ?? false,
    );
  }

  Map<String, dynamic> toJson() => {
    'selectedModelKey': selectedModelKey,
    'selectedThinkingLevel': selectedThinkingLevel,
    'effectiveModelKey': effectiveModelKey,
    'effectiveThinkingLevel': effectiveThinkingLevel,
    'fallbackApplied': fallbackApplied,
  };
}

class NotificationSummary {
  const NotificationSummary({
    this.unreadTotal = 0,
    this.byThread = const {},
  });

  final int unreadTotal;
  final Map<String, int> byThread;

  int unreadFor(String threadId) => byThread[threadId] ?? 0;

  factory NotificationSummary.fromJson(Map<String, dynamic> json) {
    final rawByThread = json['byThread'];
    final mapped = <String, int>{};
    if (rawByThread is Map) {
      for (final entry in rawByThread.entries) {
        if (entry.key is String && entry.value is num) {
          mapped[entry.key as String] = (entry.value as num).toInt();
        }
      }
    }
    return NotificationSummary(
      unreadTotal: (json['unreadTotal'] as num?)?.toInt() ?? 0,
      byThread: mapped,
    );
  }
}
