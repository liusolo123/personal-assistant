const String defaultPersonaAssistantName = 'Clio';

const List<StylePresetOption> defaultStylePresets = [
  StylePresetOption(id: 'concise', label: '简洁直接'),
  StylePresetOption(id: 'warm', label: '温暖陪伴'),
  StylePresetOption(id: 'professional', label: '专业严谨'),
  StylePresetOption(id: 'humorous', label: '轻松幽默'),
  StylePresetOption(id: 'rational', label: '理性克制'),
];

class StylePresetOption {
  const StylePresetOption({
    required this.id,
    required this.label,
  });

  final String id;
  final String label;

  factory StylePresetOption.fromJson(Map<String, dynamic> json) {
    return StylePresetOption(
      id: json['id'] as String? ?? '',
      label: json['label'] as String? ?? '',
    );
  }

  Map<String, dynamic> toJson() => {'id': id, 'label': label};
}

class PersonaLimits {
  const PersonaLimits({
    this.userAddress = 30,
    this.assistantName = 30,
    this.styleNotes = 200,
    this.basePersona = 800,
    this.stylePresets = 3,
  });

  final int userAddress;
  final int assistantName;
  final int styleNotes;
  final int basePersona;
  final int stylePresets;

  factory PersonaLimits.fromJson(Map<String, dynamic> json) {
    int read(String key, int fallback) {
      final value = json[key];
      return value is num && value > 0 ? value.toInt() : fallback;
    }

    return PersonaLimits(
      userAddress: read('userAddress', 30),
      assistantName: read('assistantName', 30),
      styleNotes: read('styleNotes', 200),
      basePersona: read('basePersona', 800),
      stylePresets: read('stylePresets', 3),
    );
  }

  Map<String, dynamic> toJson() => {
        'userAddress': userAddress,
        'assistantName': assistantName,
        'styleNotes': styleNotes,
        'basePersona': basePersona,
        'stylePresets': stylePresets,
      };
}

class PersonaFields {
  const PersonaFields({
    this.userAddress = '',
    this.assistantName = '',
    this.stylePresets = const [],
    this.styleNotes = '',
    this.basePersona = '',
  });

  final String userAddress;
  final String assistantName;
  final List<String> stylePresets;
  final String styleNotes;
  final String basePersona;

  bool get isEmpty =>
      userAddress.isEmpty &&
      assistantName.isEmpty &&
      stylePresets.isEmpty &&
      styleNotes.isEmpty &&
      basePersona.isEmpty;

  PersonaFields copyWith({
    String? userAddress,
    String? assistantName,
    List<String>? stylePresets,
    String? styleNotes,
    String? basePersona,
  }) {
    return PersonaFields(
      userAddress: userAddress ?? this.userAddress,
      assistantName: assistantName ?? this.assistantName,
      stylePresets: stylePresets ?? this.stylePresets,
      styleNotes: styleNotes ?? this.styleNotes,
      basePersona: basePersona ?? this.basePersona,
    );
  }

  factory PersonaFields.fromJson(Map<String, dynamic> json) {
    final rawPresets = json['stylePresets'];
    return PersonaFields(
      userAddress: json['userAddress'] as String? ?? '',
      assistantName: json['assistantName'] as String? ?? '',
      stylePresets: rawPresets is List
          ? rawPresets.whereType<String>().toList(growable: false)
          : const [],
      styleNotes: json['styleNotes'] as String? ?? '',
      basePersona: json['basePersona'] as String? ?? '',
    );
  }

  Map<String, dynamic> toJson() => {
        'userAddress': userAddress,
        'assistantName': assistantName,
        'stylePresets': stylePresets,
        'styleNotes': styleNotes,
        'basePersona': basePersona,
      };
}

class PersonaDraft {
  const PersonaDraft({
    required this.id,
    required this.threadId,
    required this.requestId,
    required this.fields,
    required this.keepDefault,
    required this.status,
    required this.reason,
    required this.createdAt,
    required this.resolvedAt,
  });

  final String id;
  final String threadId;
  final String? requestId;
  final PersonaFields fields;
  final bool keepDefault;
  final String status; // 'pending' | 'confirmed' | 'superseded' | 'cancelled'
  final String? reason; // 'manual_save' | 'replaced' | 'cancelled'
  final int createdAt;
  final int? resolvedAt;

  bool get isPending => status == 'pending';
  bool get isConfirmed => status == 'confirmed';

  /// Whether the draft can still be confirmed from the message card.
  bool get isConfirmable => isPending;

  String get statusLabel {
    switch (status) {
      case 'confirmed':
        return '已保存';
      case 'superseded':
        return reason == 'manual_save' ? '已由手动设置覆盖' : '已被新的草案取代';
      case 'cancelled':
        return '已取消';
      default:
        return '待确认';
    }
  }

  factory PersonaDraft.fromJson(Map<String, dynamic> json) {
    final rawFields = json['fields'];
    return PersonaDraft(
      id: json['id'] as String? ?? '',
      threadId: json['threadId'] as String? ?? '',
      requestId: json['requestId'] as String?,
      fields: PersonaFields.fromJson(
        rawFields is Map<String, dynamic> ? rawFields : const {},
      ),
      keepDefault: json['keepDefault'] as bool? ?? false,
      status: json['status'] as String? ?? 'pending',
      reason: json['reason'] as String?,
      createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
      resolvedAt: (json['resolvedAt'] as num?)?.toInt(),
    );
  }

  Map<String, dynamic> toJson() => {
        'id': id,
        'threadId': threadId,
        'requestId': requestId,
        'fields': fields.toJson(),
        'keepDefault': keepDefault,
        'status': status,
        'reason': reason,
        'createdAt': createdAt,
        'resolvedAt': resolvedAt,
      };
}

class PersonaSnapshot {
  const PersonaSnapshot({
    required this.fields,
    required this.initialized,
    required this.version,
    required this.updatedAt,
    required this.presets,
    required this.limits,
    required this.defaultAssistantName,
    required this.drafts,
  });

  final PersonaFields fields;
  final bool initialized;
  final int version;
  final int? updatedAt;
  final List<StylePresetOption> presets;
  final PersonaLimits limits;
  final String defaultAssistantName;
  final List<PersonaDraft> drafts;

  StylePresetOption? presetById(String id) {
    for (final preset in presets) {
      if (preset.id == id) return preset;
    }
    return null;
  }

  String presetLabel(String id) => presetById(id)?.label ?? id;

  PersonaDraft? draftForRequest(String requestId) {
    PersonaDraft? found;
    for (final draft in drafts) {
      if (draft.requestId != requestId) continue;
      if (found == null || draft.createdAt >= found.createdAt) {
        found = draft;
      }
    }
    return found;
  }

  factory PersonaSnapshot.fromJson(Map<String, dynamic> json) {
    final rawPresets = json['presets'];
    final rawLimits = json['limits'];
    final rawDrafts = json['drafts'];
    return PersonaSnapshot(
      fields: PersonaFields.fromJson(json),
      initialized: json['initialized'] as bool? ?? false,
      version: (json['version'] as num?)?.toInt() ?? 0,
      updatedAt: (json['updatedAt'] as num?)?.toInt(),
      presets: rawPresets is List
          ? rawPresets
              .whereType<Map<String, dynamic>>()
              .map(StylePresetOption.fromJson)
              .toList(growable: false)
          : const [],
      limits: PersonaLimits.fromJson(
        rawLimits is Map<String, dynamic> ? rawLimits : const {},
      ),
      defaultAssistantName:
          json['defaultAssistantName'] as String? ?? defaultPersonaAssistantName,
      drafts: rawDrafts is List
          ? rawDrafts
              .whereType<Map<String, dynamic>>()
              .map(PersonaDraft.fromJson)
              .toList(growable: false)
          : const [],
    );
  }

  Map<String, dynamic> toJson() => {
        ...fields.toJson(),
        'initialized': initialized,
        'version': version,
        'updatedAt': updatedAt,
        'presets': presets.map((preset) => preset.toJson()).toList(growable: false),
        'limits': limits.toJson(),
        'defaultAssistantName': defaultAssistantName,
        'drafts': drafts.map((draft) => draft.toJson()).toList(growable: false),
      };
}

/// Counts characters the same way the server does: by Unicode code point.
int personaTextLength(String text) => text.runes.length;