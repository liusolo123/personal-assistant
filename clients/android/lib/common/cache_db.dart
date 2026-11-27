import 'dart:convert';

import 'package:path/path.dart' as p;
import 'package:sqflite/sqflite.dart';

import '../models/chat_models.dart';
import '../models/thread_models.dart';

abstract class CacheStore {
  Future<List<ThreadRow>> readThreads(String accountKey);
  Future<void> saveThreads(String accountKey, List<ThreadRow> threads);

  Future<PublicModelsState?> readModels(String accountKey);
  Future<void> saveModels(String accountKey, PublicModelsState models);

  Future<List<ChatRequest>> readMessages(String accountKey, String threadId);
  Future<void> saveMessages(
    String accountKey,
    String threadId,
    List<ChatRequest> messages,
  );

  Future<String> readDraft(String accountKey, String threadId);
  Future<void> saveDraft(String accountKey, String threadId, String text);

  Future<void> clearAccount(String accountKey);
}

class SqliteCacheStore implements CacheStore {
  Database? _db;

  Future<Database> _open() async {
    if (_db != null) return _db!;
    final dbDir = await getDatabasesPath();
    final dbPath = p.join(dbDir, 'assistant_cache_v1.db');
    _db = await openDatabase(
      dbPath,
      version: 1,
      onCreate: (db, version) async {
        await db.execute('''
          CREATE TABLE cached_threads (
            account_key TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            json TEXT NOT NULL,
            PRIMARY KEY (account_key, thread_id)
          )
        ''');
        await db.execute('''
          CREATE TABLE cached_models (
            account_key TEXT PRIMARY KEY,
            json TEXT NOT NULL
          )
        ''');
        await db.execute('''
          CREATE TABLE cached_messages (
            account_key TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            request_id TEXT NOT NULL,
            seq INTEGER NOT NULL,
            received_at INTEGER NOT NULL,
            json TEXT NOT NULL,
            PRIMARY KEY (account_key, thread_id, request_id)
          )
        ''');
        await db.execute('''
          CREATE INDEX idx_cached_messages_order
          ON cached_messages (account_key, thread_id, seq, received_at)
        ''');
        await db.execute('''
          CREATE TABLE cached_drafts (
            account_key TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            text TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (account_key, thread_id)
          )
        ''');
      },
    );
    return _db!;
  }

  @override
  Future<List<ThreadRow>> readThreads(String accountKey) async {
    final db = await _open();
    final rows = await db.query(
      'cached_threads',
      where: 'account_key = ?',
      whereArgs: [accountKey],
      orderBy: 'updated_at DESC',
    );
    final result = <ThreadRow>[];
    for (final row in rows) {
      try {
        final decoded = jsonDecode(row['json'] as String);
        if (decoded is Map<String, dynamic>) {
          result.add(ThreadRow.fromJson(decoded));
        }
      } catch (_) {
        // Ignore malformed cache row.
      }
    }
    return result;
  }

  @override
  Future<void> saveThreads(String accountKey, List<ThreadRow> threads) async {
    final db = await _open();
    await db.transaction((txn) async {
      await txn.delete(
        'cached_threads',
        where: 'account_key = ?',
        whereArgs: [accountKey],
      );
      for (final thread in threads) {
        await txn.insert(
          'cached_threads',
          {
            'account_key': accountKey,
            'thread_id': thread.id,
            'updated_at': thread.updatedAt,
            'json': jsonEncode(thread.toJson()),
          },
          conflictAlgorithm: ConflictAlgorithm.replace,
        );
      }
    });
  }

  @override
  Future<PublicModelsState?> readModels(String accountKey) async {
    final db = await _open();
    final rows = await db.query(
      'cached_models',
      where: 'account_key = ?',
      whereArgs: [accountKey],
      limit: 1,
    );
    if (rows.isEmpty) return null;
    try {
      final decoded = jsonDecode(rows.first['json'] as String);
      if (decoded is Map<String, dynamic>) {
        return PublicModelsState.fromJson(decoded);
      }
    } catch (_) {
      return null;
    }
    return null;
  }

  @override
  Future<void> saveModels(String accountKey, PublicModelsState models) async {
    final db = await _open();
    await db.insert(
      'cached_models',
      {
        'account_key': accountKey,
        'json': jsonEncode(models.toJson()),
      },
      conflictAlgorithm: ConflictAlgorithm.replace,
    );
  }

  @override
  Future<List<ChatRequest>> readMessages(
    String accountKey,
    String threadId,
  ) async {
    final db = await _open();
    final rows = await db.query(
      'cached_messages',
      where: 'account_key = ? AND thread_id = ?',
      whereArgs: [accountKey, threadId],
      orderBy: 'seq ASC, received_at ASC',
    );
    final result = <ChatRequest>[];
    for (final row in rows) {
      try {
        final decoded = jsonDecode(row['json'] as String);
        if (decoded is Map<String, dynamic>) {
          result.add(ChatRequest.fromJson(decoded));
        }
      } catch (_) {
        // Ignore malformed cache row.
      }
    }
    return result;
  }

  @override
  Future<void> saveMessages(
    String accountKey,
    String threadId,
    List<ChatRequest> messages,
  ) async {
    final db = await _open();
    await db.transaction((txn) async {
      await txn.delete(
        'cached_messages',
        where: 'account_key = ? AND thread_id = ?',
        whereArgs: [accountKey, threadId],
      );
      for (var i = 0; i < messages.length; i++) {
        final req = messages[i];
        await txn.insert(
          'cached_messages',
          {
            'account_key': accountKey,
            'thread_id': threadId,
            'request_id': req.requestId,
            'seq': req.seq ?? (1000000000 + i),
            'received_at': req.receivedAt,
            'json': jsonEncode(req.toJson()),
          },
          conflictAlgorithm: ConflictAlgorithm.replace,
        );
      }
    });
  }

  @override
  Future<String> readDraft(String accountKey, String threadId) async {
    final db = await _open();
    final rows = await db.query(
      'cached_drafts',
      columns: ['text'],
      where: 'account_key = ? AND thread_id = ?',
      whereArgs: [accountKey, threadId],
      limit: 1,
    );
    if (rows.isEmpty) return '';
    return rows.first['text'] as String? ?? '';
  }

  @override
  Future<void> saveDraft(
    String accountKey,
    String threadId,
    String text,
  ) async {
    final db = await _open();
    if (text.isEmpty) {
      await db.delete(
        'cached_drafts',
        where: 'account_key = ? AND thread_id = ?',
        whereArgs: [accountKey, threadId],
      );
      return;
    }
    await db.insert(
      'cached_drafts',
      {
        'account_key': accountKey,
        'thread_id': threadId,
        'text': text,
        'updated_at': DateTime.now().millisecondsSinceEpoch,
      },
      conflictAlgorithm: ConflictAlgorithm.replace,
    );
  }

  @override
  Future<void> clearAccount(String accountKey) async {
    final db = await _open();
    await db.transaction((txn) async {
      for (final table in const [
        'cached_threads',
        'cached_models',
        'cached_messages',
        'cached_drafts',
      ]) {
        await txn.delete(
          table,
          where: 'account_key = ?',
          whereArgs: [accountKey],
        );
      }
    });
  }
}

class InMemoryCacheStore implements CacheStore {
  final Map<String, List<ThreadRow>> _threads = {};
  final Map<String, PublicModelsState> _models = {};
  final Map<String, List<ChatRequest>> _messages = {};
  final Map<String, String> _drafts = {};

  String _threadKey(String accountKey, String threadId) =>
      '$accountKey::$threadId';

  @override
  Future<List<ThreadRow>> readThreads(String accountKey) async =>
      List.unmodifiable(_threads[accountKey] ?? const []);

  @override
  Future<void> saveThreads(String accountKey, List<ThreadRow> threads) async {
    _threads[accountKey] = List.of(threads);
  }

  @override
  Future<PublicModelsState?> readModels(String accountKey) async =>
      _models[accountKey];

  @override
  Future<void> saveModels(String accountKey, PublicModelsState models) async {
    _models[accountKey] = models;
  }

  @override
  Future<List<ChatRequest>> readMessages(
    String accountKey,
    String threadId,
  ) async =>
      List.unmodifiable(_messages[_threadKey(accountKey, threadId)] ?? const []);

  @override
  Future<void> saveMessages(
    String accountKey,
    String threadId,
    List<ChatRequest> messages,
  ) async {
    _messages[_threadKey(accountKey, threadId)] = List.of(messages);
  }

  @override
  Future<String> readDraft(String accountKey, String threadId) async =>
      _drafts[_threadKey(accountKey, threadId)] ?? '';

  @override
  Future<void> saveDraft(
    String accountKey,
    String threadId,
    String text,
  ) async {
    final key = _threadKey(accountKey, threadId);
    if (text.isEmpty) {
      _drafts.remove(key);
    } else {
      _drafts[key] = text;
    }
  }

  @override
  Future<void> clearAccount(String accountKey) async {
    _threads.remove(accountKey);
    _models.remove(accountKey);
    _messages.removeWhere((k, _) => k.startsWith('$accountKey::'));
    _drafts.removeWhere((k, _) => k.startsWith('$accountKey::'));
  }
}
