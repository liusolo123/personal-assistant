import 'dart:io';

import 'package:material_ui/material_ui.dart';

import '../common/app_theme.dart';
import '../common/formatters.dart';
import '../models/thread_models.dart';
import '../states/chat_state.dart';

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
    required this.stagedAttachments,
    required this.hasShareBanner,
    required this.activeThreads,
    required this.currentThreadId,
    required this.assistantName,
    required this.onChanged,
    required this.onSend,
    required this.onStop,
    required this.onRestoreThread,
    required this.onSelectModel,
    required this.onPickGallery,
    required this.onTakePhoto,
    required this.onPickDocuments,
    required this.onRemoveStaged,
    required this.onRetryStaged,
    required this.onPreviewStagedImage,
    required this.onSwitchShareTarget,
    required this.onDismissShareBanner,
  });

  final TextEditingController controller;
  final bool archived;
  final bool sending;
  final bool isRunning;
  final bool isStopping;
  final PublicModelsState modelsState;
  final ThreadModelSelection? selection;
  final List<StagedAttachment> stagedAttachments;
  final bool hasShareBanner;
  final List<ThreadRow> activeThreads;
  final String currentThreadId;
  final String assistantName;
  final ValueChanged<String> onChanged;
  final VoidCallback onSend;
  final VoidCallback onStop;
  final VoidCallback onRestoreThread;
  final Future<void> Function(String modelKey, String? thinkingLevel)
      onSelectModel;
  final VoidCallback onPickGallery;
  final VoidCallback onTakePhoto;
  final VoidCallback onPickDocuments;
  final void Function(String attachmentId) onRemoveStaged;
  final void Function(String attachmentId) onRetryStaged;
  final void Function(StagedAttachment item) onPreviewStagedImage;
  final void Function(String threadId) onSwitchShareTarget;
  final VoidCallback onDismissShareBanner;

  PublicModelOption? get _effectiveModel {
    final key = selection?.effectiveModelKey ?? modelsState.defaultModelKey;
    return modelsState.findModel(key) ??
        (modelsState.models.isNotEmpty ? modelsState.models.first : null);
  }

  void _openAttachSheet(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (sheetContext) {
        return SafeArea(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              ListTile(
                leading: Icon(Icons.photo_library_outlined, color: p.focus),
                title: const Text('从相册选图'),
                subtitle: const Text('PNG / JPG / WEBP，单张最大 5 MiB'),
                onTap: () {
                  Navigator.of(sheetContext).pop();
                  onPickGallery();
                },
              ),
              ListTile(
                leading: Icon(Icons.photo_camera_outlined, color: p.focus),
                title: const Text('拍照'),
                subtitle: const Text('直接拍摄照片作为附件发送'),
                onTap: () {
                  Navigator.of(sheetContext).pop();
                  onTakePhoto();
                },
              ),
              ListTile(
                leading: Icon(Icons.description_outlined, color: p.focus),
                title: const Text('选择文档'),
                subtitle: const Text('PDF / DOCX / XLSX / PPTX / MD，最大 20 MiB'),
                onTap: () {
                  Navigator.of(sheetContext).pop();
                  onPickDocuments();
                },
              ),
              const SizedBox(height: 8),
            ],
          ),
        );
      },
    );
  }

  void _openShareTargetSheet(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (sheetContext) {
        return SafeArea(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Text(
                  '选择分享内容的目标会话',
                  style: TextStyle(
                    color: p.ink,
                    fontSize: 16,
                    fontWeight: FontWeight.w700,
                  ),
                ),
                const SizedBox(height: 10),
                ConstrainedBox(
                  constraints: const BoxConstraints(maxHeight: 280),
                  child: ListView.builder(
                    shrinkWrap: true,
                    itemCount: activeThreads.length,
                    itemBuilder: (context, index) {
                      final thread = activeThreads[index];
                      final selected = thread.id == currentThreadId;
                      return ListTile(
                        dense: true,
                        selected: selected,
                        selectedTileColor: p.tint,
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(10),
                        ),
                        leading: Icon(
                          thread.isMain
                              ? Icons.chat_bubble_outline
                              : Icons.forum_outlined,
                          size: 18,
                          color: selected ? p.focus : p.muted,
                        ),
                        title: Text(thread.title),
                        trailing: selected
                            ? Icon(Icons.check, color: p.focus, size: 18)
                            : null,
                        onTap: () {
                          Navigator.of(sheetContext).pop();
                          if (thread.id != currentThreadId) {
                            onSwitchShareTarget(thread.id);
                          }
                        },
                      );
                    },
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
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
    final currentThreadTitle = activeThreads
            .where((t) => t.id == currentThreadId)
            .firstOrNull
            ?.title ??
        '主会话';
    final hasUploaded = stagedAttachments
        .any((a) => a.state == StagedUploadState.uploaded);
    final hasUploading = stagedAttachments
        .any((a) => a.state == StagedUploadState.uploading);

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
            if (hasShareBanner)
              Container(
                margin: const EdgeInsets.only(bottom: 8),
                padding:
                    const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                decoration: BoxDecoration(
                  color: p.tint,
                  borderRadius: BorderRadius.circular(10),
                  border: Border.all(color: p.line),
                ),
                child: Row(
                  children: [
                    Icon(Icons.share_outlined, size: 15, color: p.focus),
                    const SizedBox(width: 6),
                    Text(
                      '来自分享 · 发送至',
                      style: TextStyle(color: p.muted, fontSize: 12.5),
                    ),
                    const SizedBox(width: 4),
                    InkWell(
                      key: const Key('share_target_switcher'),
                      borderRadius: BorderRadius.circular(6),
                      onTap: () => _openShareTargetSheet(context),
                      child: Padding(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 6,
                          vertical: 2,
                        ),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            ConstrainedBox(
                              constraints: const BoxConstraints(maxWidth: 120),
                              child: Text(
                                currentThreadTitle,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  color: p.focus,
                                  fontSize: 12.5,
                                  fontWeight: FontWeight.w700,
                                ),
                              ),
                            ),
                            Icon(
                              Icons.arrow_drop_down,
                              size: 18,
                              color: p.focus,
                            ),
                          ],
                        ),
                      ),
                    ),
                    const Spacer(),
                    InkWell(
                      onTap: onDismissShareBanner,
                      child: Icon(Icons.close, size: 16, color: p.muted),
                    ),
                  ],
                ),
              ),
            if (stagedAttachments.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: SizedBox(
                  height: 68,
                  child: ListView.separated(
                    scrollDirection: Axis.horizontal,
                    itemCount: stagedAttachments.length,
                    separatorBuilder: (_, _) => const SizedBox(width: 8),
                    itemBuilder: (context, index) {
                      final item = stagedAttachments[index];
                      return _StagedAttachmentChip(
                        item: item,
                        onRemove: () => onRemoveStaged(item.id),
                        onRetry: () => onRetryStaged(item.id),
                        onPreview: item.isImage
                            ? () => onPreviewStagedImage(item)
                            : null,
                      );
                    },
                  ),
                ),
              ),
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
                final canSend = (hasText || hasUploaded) && !hasUploading && !sending;
                final showStop = isRunning && !hasText && !hasUploaded;
                return Row(
                  crossAxisAlignment: CrossAxisAlignment.end,
                  children: [
                    IconButton(
                      key: const Key('attach_file_button'),
                      tooltip: '添加图片或文档',
                      onPressed: sending ? null : () => _openAttachSheet(context),
                      icon: Icon(Icons.add_circle_outline, color: p.focus),
                    ),
                    Expanded(
                      child: TextField(
                        key: const Key('chat_input_field'),
                        controller: controller,
                        minLines: 1,
                        maxLines: 5,
                        textInputAction: TextInputAction.newline,
                        onChanged: onChanged,
                        decoration: InputDecoration(
                          hintText: isRunning
                              ? '输入消息将排队发送…'
                              : '发消息给$assistantName…',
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
                        onPressed: canSend ? onSend : null,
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

class _StagedAttachmentChip extends StatelessWidget {
  const _StagedAttachmentChip({
    required this.item,
    required this.onRemove,
    required this.onRetry,
    this.onPreview,
  });

  final StagedAttachment item;
  final VoidCallback onRemove;
  final VoidCallback onRetry;
  final VoidCallback? onPreview;

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    final isFailed = item.state == StagedUploadState.failed;
    final isUploading = item.state == StagedUploadState.uploading;

    return Stack(
      clipBehavior: Clip.none,
      children: [
        GestureDetector(
          onTap: isFailed ? onRetry : onPreview,
          child: Container(
            width: item.isImage ? 64 : 148,
            height: 64,
            decoration: BoxDecoration(
              color: isFailed ? p.warningTint : p.surface,
              borderRadius: BorderRadius.circular(10),
              border: Border.all(color: isFailed ? p.warning : p.line),
            ),
            clipBehavior: Clip.antiAlias,
            child: item.isImage
                ? Stack(
                    fit: StackFit.expand,
                    children: [
                      Image.file(
                        File(item.localPath),
                        fit: BoxFit.cover,
                        errorBuilder: (_, _, _) => Icon(
                          Icons.image_outlined,
                          color: p.muted,
                        ),
                      ),
                      if (isUploading)
                        Container(
                          color: Colors.black45,
                          child: const Center(
                            child: SizedBox(
                              width: 18,
                              height: 18,
                              child: CircularProgressIndicator(
                                strokeWidth: 2,
                                color: Colors.white,
                              ),
                            ),
                          ),
                        ),
                      if (isFailed)
                        Container(
                          color: Colors.black54,
                          child: const Center(
                            child: Icon(
                              Icons.refresh,
                              color: Colors.white,
                              size: 20,
                            ),
                          ),
                        ),
                    ],
                  )
                : Padding(
                    padding: const EdgeInsets.fromLTRB(8, 6, 20, 6),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisAlignment: MainAxisAlignment.center,
                      children: [
                        Row(
                          children: [
                            if (isUploading)
                              SizedBox(
                                width: 13,
                                height: 13,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                  color: p.action,
                                ),
                              )
                            else
                              Icon(
                                isFailed
                                    ? Icons.error_outline
                                    : Icons.description_outlined,
                                size: 15,
                                color: isFailed ? p.warning : p.focus,
                              ),
                            const SizedBox(width: 4),
                            Expanded(
                              child: Text(
                                item.name,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  color: p.ink,
                                  fontSize: 12,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 3),
                        Text(
                          isFailed
                              ? '失败，点击重试'
                              : isUploading
                                  ? '上传中…'
                                  : item.format.toUpperCase(),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            color: isFailed ? p.warning : p.muted,
                            fontSize: 11,
                          ),
                        ),
                      ],
                    ),
                  ),
          ),
        ),
        Positioned(
          top: 2,
          right: 2,
          child: GestureDetector(
            onTap: onRemove,
            child: Container(
              width: 18,
              height: 18,
              decoration: BoxDecoration(
                color: Colors.black54,
                borderRadius: BorderRadius.circular(999),
              ),
              child: const Icon(Icons.close, size: 12, color: Colors.white),
            ),
          ),
        ),
      ],
    );
  }
}
