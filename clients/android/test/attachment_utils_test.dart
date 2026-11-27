import 'dart:convert';

import 'package:assistant/common/attachment_utils.dart';
import 'package:crypto/crypto.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('AttachmentUtils', () {
    test('recognizes supported formats and size limits', () {
      expect(AttachmentUtils.formatFromFileName('photo.JPG'), 'jpeg');
      expect(AttachmentUtils.formatFromFileName('notes.md'), 'md');
      expect(AttachmentUtils.formatFromFileName('report.pdf'), 'pdf');
      expect(AttachmentUtils.formatFromFileName('archive.zip'), isNull);
      expect(AttachmentUtils.formatFromFileName('noext'), isNull);

      expect(AttachmentUtils.isImageFormat('png'), isTrue);
      expect(AttachmentUtils.isImageFormat('pdf'), isFalse);
      expect(
        AttachmentUtils.maxBytesForFormat('webp'),
        5 * 1024 * 1024,
      );
      expect(
        AttachmentUtils.maxBytesForFormat('docx'),
        20 * 1024 * 1024,
      );
    });

    test('computes attachmentDigest matching server AttachmentStore.commit', () {
      expect(AttachmentUtils.computeAttachmentDigest(const []), isNull);

      final digest = AttachmentUtils.computeAttachmentDigest(['b-id', 'a-id']);
      final expected = sha256.convert(utf8.encode('a-id\nb-id\n')).toString();
      expect(digest, expected);
    });
  });
}
