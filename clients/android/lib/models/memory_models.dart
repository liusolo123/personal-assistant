/// One entry in the canonical MEMORY.md file.
class MemoryEntry {
  const MemoryEntry({required this.id, required this.text, required this.kind});

  final String id;
  final String text;

  /// 'statement' for things the user said, 'inference' for assistant guesses.
  final String kind;

  bool get isStatement => kind == 'statement';
  bool get isInference => kind == 'inference';

  factory MemoryEntry.fromJson(Map<String, dynamic> json) {
    return MemoryEntry(
      id: json['id'] as String? ?? '',
      text: json['text'] as String? ?? '',
      kind: json['kind'] as String? ?? 'statement',
    );
  }
}

/// One row of the memory change journal.
class MemoryChange {
  const MemoryChange({
    required this.revision,
    required this.at,
    required this.kind,
    required this.entries,
    this.source,
    this.undoEntry,
  });

  final int revision;
  final int at;
  final String kind;
  final int entries;
  final String? source;
  final String? undoEntry;

  factory MemoryChange.fromJson(Map<String, dynamic> json) {
    return MemoryChange(
      revision: (json['revision'] as num?)?.toInt() ?? 0,
      at: (json['at'] as num?)?.toInt() ?? 0,
      kind: json['kind'] as String? ?? '',
      entries: (json['entries'] as num?)?.toInt() ?? 0,
      source: json['source'] as String?,
      undoEntry: json['undoEntry'] as String?,
    );
  }
}

/// The full memory snapshot returned by GET /api/memory and after each save.
class MemorySnapshot {
  const MemorySnapshot({
    required this.markdown,
    required this.version,
    required this.entries,
    required this.changes,
    required this.forgottenAt,
    required this.needsReview,
  });

  final String markdown;
  final String version;
  final List<MemoryEntry> entries;
  final List<MemoryChange> changes;
  final int? forgottenAt;
  final bool needsReview;

  int get statementCount => entries.where((entry) => entry.isStatement).length;

  int get inferenceCount => entries.where((entry) => entry.isInference).length;

  /// The journal is newest-first, so the first row is the latest change.
  int? get lastChangedAt => changes.isEmpty ? null : changes.first.at;

  factory MemorySnapshot.fromJson(Map<String, dynamic> json) {
    final rawEntries = json['entries'];
    final rawChanges = json['changes'];
    return MemorySnapshot(
      markdown: json['markdown'] as String? ?? '',
      version: json['version'] as String? ?? '',
      entries: rawEntries is List
          ? rawEntries
                .whereType<Map<String, dynamic>>()
                .map(MemoryEntry.fromJson)
                .toList(growable: false)
          : const [],
      changes: rawChanges is List
          ? rawChanges
                .whereType<Map<String, dynamic>>()
                .map(MemoryChange.fromJson)
                .toList(growable: false)
          : const [],
      forgottenAt: (json['forgottenAt'] as num?)?.toInt(),
      needsReview: json['needsReview'] as bool? ?? false,
    );
  }
}
