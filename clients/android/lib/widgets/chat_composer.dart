import 'package:material_ui/material_ui.dart';

import '../common/app_theme.dart';
import '../common/formatters.dart';
import '../models/thread_models.dart';

class ChatComposer extends StatelessWidget {
  const ChatComposer({
    super.key,
    required this.controller,
    required this.archived,
    required this.sending,
    required this.isRunning,
    required this.isStopping,
    required this.modelsState,
    required this.selection,
    required this.onChanged,
    required this.onSend,
    required this.onStop,
    required this.onRestoreThread,
    required this.onSelectModel,
  });

  final TextEditingController controller;
  final bool archived;
  final bool sending;
  final bool isRunning;
  final bool isStopping;
  final PublicModelsState modelsState;
  final ThreadModelSelection? selection;
  final ValueChanged<String> onChanged;
  final VoidCallback onSend;
  final VoidCallback onStop;
  final VoidCallback onRestoreThread;
  final Future<void> Function(String modelKey, String? thinkingLevel)
      onSelectModel;

  PublicModelOption? get _effectiveModel {
    final key = selection?.effectiveModelKey ?? modelsState.defaultModelKey;
    return modelsState.findModel(key) ??
        (modelsState.models.isNotEmpty ? modelsState.models.first : null);
  }

  void _openModelSheet(BuildContext context) {
    if (modelsState.models.isEmpty) return;
    final currentModel = _effectiveModel;
    var chosenKey = currentModel?.modelKey ?? modelsState.models.first.modelKey;
    var chosenLevel = selection?.effectiveThinkingLevel ??
        currentModel?.defaultThinkingLevel ??
        'off';

    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (sheetContext) {
        return StatefulBuilder(
          builder: (context, setSheetState) {
            final p = AppTheme.paletteOf(context);
            final selectedOption =
                modelsState.findModel(chosenKey) ?? modelsState.models.first;
            final levels = selectedOption.supportedThinkingLevels;
            if (!levels.contains(chosenLevel)) {
              chosenLevel = selectedOption.defaultThinkingLevel;
            }

            return SafeArea(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Text(
                      '当前会话模型与思考强度',
                      style: TextStyle(
                        color: p.ink,
                        fontSize: 16,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    const SizedBox(height: 12),
                    ConstrainedBox(
                      constraints: const BoxConstraints(maxHeight: 240),
                      child: ListView.builder(
                        shrinkWrap: true,
                        itemCount: modelsState.models.length,
                        itemBuilder: (context, index) {
                          final model = modelsState.models[index];
                          final isSelected = model.modelKey == chosenKey;
                          return ListTile(
                            dense: true,
                            shape: RoundedRectangleBorder(
                              borderRadius: BorderRadius.circular(10),
                            ),
                            selected: isSelected,
                            selectedTileColor: p.tint,
                            title: Text(
                              model.displayName,
                              style: TextStyle(
                                color: isSelected ? p.focus : p.ink,
                                fontWeight: isSelected
                                    ? FontWeight.w600
                                    : FontWeight.w500,
                              ),
                            ),
                            subtitle: Text(
                              [
                                if (model.isDefault) '默认',
                                model.supportsImages ? '支持图片' : '仅文字',
                                if (model.reasoning) '支持思考',
                              ].join(' · '),
                              style: TextStyle(color: p.muted, fontSize: 12),
                            ),
                            trailing: isSelected
                                ? Icon(Icons.check, color: p.focus, size: 18)
                                : null,
                            onTap: () {
                              setSheetState(() {
                                chosenKey = model.modelKey;
                                chosenLevel = model.defaultThinkingLevel;
                              });
                            },
                          );
                        },
                      ),
                    ),
                    if (levels.length > 1) ...[
                      const SizedBox(height: 12),
                      Text(
                        '思考强度',
                        style: TextStyle(
                          color: p.muted,
                          fontSize: 13,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                      const SizedBox(height: 8),
                      Wrap(
                        spacing: 8,
                        runSpacing: 8,
                        children: [
                          for (final level in levels)
                            ChoiceChip(
                              label: Text(thinkingLevelLabel(level)),
                              selected: chosenLevel == level,
                              onSelected: (_) {
                                setSheetState(() {
                                  chosenLevel = level;
                                });
                              },
                            ),
                        ],
                      ),
                    ],
                    const SizedBox(height: 16),
                    FilledButton(
                      onPressed: () async {
                        Navigator.of(sheetContext).pop();
                        await onSelectModel(
                          chosenKey,
                          levels.length > 1 ? chosenLevel : null,
                        );
                      },
                      child: const Text('应用到当前会话'),
                    ),
                  ],
                ),
              ),
            );
          },
        );
      },
    );
  }

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    if (archived) {
      return Container(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
        decoration: BoxDecoration(
          color: p.paper,
          border: Border(top: BorderSide(color: p.line)),
        ),
        child: SafeArea(
          top: false,
          child: Row(
            children: [
              Expanded(
                child: Text(
                  '该旁聊已归档，恢复后可继续对话。',
                  style: TextStyle(color: p.muted, fontSize: 13.5),
                ),
              ),
              const SizedBox(width: 12),
              FilledButton(
                onPressed: onRestoreThread,
                child: const Text('恢复旁聊'),
              ),
            ],
          ),
        ),
      );
    }

    final model = _effectiveModel;
    final effectiveLevel = selection?.effectiveThinkingLevel ??
        model?.defaultThinkingLevel ??
        'off';

    return Container(
      padding: const EdgeInsets.fromLTRB(12, 8, 12, 10),
      decoration: BoxDecoration(
        color: p.paper,
        border: Border(top: BorderSide(color: p.line)),
      ),
      child: SafeArea(
        top: false,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            if (model != null)
              Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: Row(
                  children: [
                    InkWell(
                      key: const Key('model_selector_chip'),
                      borderRadius: BorderRadius.circular(999),
                      onTap: () => _openModelSheet(context),
                      child: Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 10,
                          vertical: 5,
                        ),
                        decoration: BoxDecoration(
                          color: p.surface,
                          borderRadius: BorderRadius.circular(999),
                          border: Border.all(color: p.line),
                        ),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Icon(
                              Icons.auto_awesome_outlined,
                              size: 14,
                              color: p.focus,
                            ),
                            const SizedBox(width: 6),
                            ConstrainedBox(
                              constraints: const BoxConstraints(maxWidth: 165),
                              child: Text(
                                model.displayName,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  color: p.ink,
                                  fontSize: 12.5,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            ),
                            if (model.supportedThinkingLevels.length > 1) ...[
                              Text(
                                ' · ${thinkingLevelLabel(effectiveLevel)}',
                                style: TextStyle(color: p.muted, fontSize: 12),
                              ),
                            ],
                            const SizedBox(width: 2),
                            Icon(Icons.expand_more, size: 15, color: p.muted),
                          ],
                        ),
                      ),
                    ),
                    if (!model.supportsImages) ...[
                      const SizedBox(width: 8),
                      Text(
                        '仅文字',
                        style: TextStyle(color: p.muted, fontSize: 11.5),
                      ),
                    ],
                  ],
                ),
              ),
            ValueListenableBuilder<TextEditingValue>(
              valueListenable: controller,
              builder: (context, value, _) {
                final hasText = value.text.trim().isNotEmpty;
                final showStop = isRunning && !hasText;
                return Row(
                  crossAxisAlignment: CrossAxisAlignment.end,
                  children: [
                    Expanded(
                      child: TextField(
                        key: const Key('chat_input_field'),
                        controller: controller,
                        minLines: 1,
                        maxLines: 5,
                        textInputAction: TextInputAction.newline,
                        onChanged: onChanged,
                        decoration: InputDecoration(
                          hintText: isRunning ? '输入消息将排队发送…' : '输入消息…',
                          isDense: true,
                          contentPadding: const EdgeInsets.symmetric(
                            horizontal: 14,
                            vertical: 11,
                          ),
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                    if (showStop)
                      IconButton.filled(
                        key: const Key('stop_reply_button'),
                        tooltip: '停止回复',
                        onPressed: isStopping ? null : onStop,
                        style: IconButton.styleFrom(
                          backgroundColor: p.warning,
                          foregroundColor: Colors.white,
                          minimumSize: const Size(44, 44),
                        ),
                        icon: isStopping
                            ? const SizedBox(
                                width: 18,
                                height: 18,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                  color: Colors.white,
                                ),
                              )
                            : const Icon(Icons.stop_rounded),
                      )
                    else
                      IconButton.filled(
                        key: const Key('send_message_button'),
                        tooltip: isRunning ? '排队发送' : '发送',
                        onPressed: (hasText && !sending) ? onSend : null,
                        style: IconButton.styleFrom(
                          backgroundColor: p.action,
                          foregroundColor: p.actionInk,
                          minimumSize: const Size(44, 44),
                        ),
                        icon: sending
                            ? SizedBox(
                                width: 18,
                                height: 18,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                  color: p.actionInk,
                                ),
                              )
                            : const Icon(Icons.arrow_upward_rounded),
                      ),
                  ],
                );
              },
            ),
          ],
        ),
      ),
    );
  }
}
