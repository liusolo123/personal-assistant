import 'dart:convert';

import 'package:crypto/crypto.dart';

class AttachmentUtils {
  const AttachmentUtils._();

  static const int maxImageBytes = 5 * 1024 * 1024;
  static const int maxDocumentBytes = 20 * 1024 * 1024;
  static const int maxTotalBytes = 50000000;

  static const Map<String, String> extensionToFormat = {
    'png': 'png',
    'jpg': 'jpeg',
    'jpeg': 'jpeg',
    'webp': 'webp',
    'pdf': 'pdf',
    'docx': 'docx',
    'xlsx': 'xlsx',
    'pptx': 'pptx',
    'md': 'md',
  };

  static const Map<String, String> formatToMimeType = {
    'png': 'image/png',
    'jpeg': 'image/jpeg',
    'webp': 'image/webp',
    'pdf': 'application/pdf',
    'docx':
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'xlsx':
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'pptx':
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'md': 'text/markdown',
    'html': 'text/html',
  };

  static const List<String> allowedDocumentExtensions = [
    'pdf',
    'docx',
    'xlsx',
    'pptx',
    'md',
    'png',
    'jpg',
    'jpeg',
    'webp',
  ];

  static String? formatFromFileName(String fileName) {
    final dot = fileName.lastIndexOf('.');
    if (dot <= 0 || dot == fileName.length - 1) return null;
    final ext = fileName.substring(dot + 1).toLowerCase();
    return extensionToFormat[ext];
  }

  static bool isImageFormat(String format) {
    return format == 'png' || format == 'jpeg' || format == 'webp';
  }

  static int maxBytesForFormat(String format) {
    return isImageFormat(format) ? maxImageBytes : maxDocumentBytes;
  }

  static String mimeTypeForFormat(String format) {
    return formatToMimeType[format.toLowerCase()] ?? 'application/octet-stream';
  }

  static String formatFileSize(int bytes) {
    if (bytes < 1024) return '$bytes B';
    if (bytes < 1024 * 1024) {
      return '${(bytes / 1024).toStringAsFixed(1)} KiB';
    }
    return '${(bytes / (1024 * 1024)).toStringAsFixed(1)} MiB';
  }

  /// Matches server `AttachmentStore.commit`: lexicographically sorted IDs,
  /// each followed by `\n`, hashed with SHA-256 hex.
  static String? computeAttachmentDigest(Iterable<String> attachmentIds) {
    final sorted = attachmentIds.toList()..sort();
    if (sorted.isEmpty) return null;
    final payload = sorted.map((id) => '$id\n').join();
    return sha256.convert(utf8.encode(payload)).toString();
  }
}
