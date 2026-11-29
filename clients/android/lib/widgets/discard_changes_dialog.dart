import 'package:material_ui/material_ui.dart';

import '../common/app_theme.dart';

/// Asks before leaving an editor with unsaved changes.
Future<bool> confirmDiscardChanges(
  BuildContext context, {
  required String message,
}) async {
  final p = AppTheme.paletteOf(context);
  final confirmed = await showDialog<bool>(
    context: context,
    builder: (dialogContext) {
      return AlertDialog(
        key: const Key('discard_changes_dialog'),
        title: const Text('放弃未保存的修改？'),
        content: Text(message),
        actions: [
          TextButton(
            key: const Key('discard_changes_keep_editing'),
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('继续编辑'),
          ),
          FilledButton(
            key: const Key('discard_changes_confirm'),
            onPressed: () => Navigator.of(dialogContext).pop(true),
            style: FilledButton.styleFrom(
              backgroundColor: p.warning,
              foregroundColor: Colors.white,
            ),
            child: const Text('放弃修改'),
          ),
        ],
      );
    },
  );
  return confirmed == true;
}
