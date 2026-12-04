class GitHubStatus {
  const GitHubStatus({required this.configured, this.updatedAt});

  factory GitHubStatus.fromJson(Map<String, dynamic> json) {
    return GitHubStatus(
      configured: json['configured'] == true,
      updatedAt: (json['updatedAt'] as num?)?.toInt(),
    );
  }

  final bool configured;
  final int? updatedAt;
}

class GitHubRepository {
  const GitHubRepository({
    required this.fullName,
    required this.defaultBranch,
    required this.isPrivate,
    this.updatedAt,
  });

  factory GitHubRepository.fromJson(Map<String, dynamic> json) {
    return GitHubRepository(
      fullName: json['fullName'] as String? ?? '',
      defaultBranch: json['defaultBranch'] as String? ?? '',
      isPrivate: json['private'] == true,
      updatedAt: (json['updatedAt'] as num?)?.toInt(),
    );
  }

  final String fullName;
  final String defaultBranch;
  final bool isPrivate;
  final int? updatedAt;
}

class GitHubSnapshot {
  const GitHubSnapshot({
    required this.configured,
    this.updatedAt,
    this.tokenExpiresAt,
    this.repositories = const [],
  });

  factory GitHubSnapshot.fromJson(Map<String, dynamic> json) {
    return GitHubSnapshot(
      configured: json['configured'] == true,
      updatedAt: (json['updatedAt'] as num?)?.toInt(),
      tokenExpiresAt: (json['tokenExpiresAt'] as num?)?.toInt(),
      repositories: _repositories(json['repositories']),
    );
  }

  final bool configured;
  final int? updatedAt;
  final int? tokenExpiresAt;
  final List<GitHubRepository> repositories;
}

class GitHubConnection {
  const GitHubConnection({
    this.checkedAt,
    this.tokenExpiresAt,
    this.repositories = const [],
  });

  factory GitHubConnection.fromJson(Map<String, dynamic> json) {
    return GitHubConnection(
      checkedAt: (json['checkedAt'] as num?)?.toInt(),
      tokenExpiresAt: (json['tokenExpiresAt'] as num?)?.toInt(),
      repositories: _repositories(json['repositories']),
    );
  }

  final int? checkedAt;
  final int? tokenExpiresAt;
  final List<GitHubRepository> repositories;
}

List<GitHubRepository> _repositories(Object? raw) {
  if (raw is! List) return const [];
  return raw
      .whereType<Map<String, dynamic>>()
      .map(GitHubRepository.fromJson)
      .where((repository) => repository.fullName.isNotEmpty)
      .toList(growable: false);
}
