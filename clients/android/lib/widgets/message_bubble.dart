import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

import '../common/app_theme.dart';
import '../common/attachment_utils.dart';
import '../common/formatters.dart';
import '../models/chat_models.dart';
import '../models/persona_models.dart';
import 'markdown_math_view.dart';
import 'persona_draft_card.dart';

class MessageTurnView extends StatelessWidget {
  const MessageTurnView({
    super.key,
    required this.request,
    this.liveDraft,
    this.liveActivity,
    required this.canPromoteQueued,
    required this.onPromoteQueued,
    required this.onResend,
    required this.authHeaders,
    required this.attachmentUrlBuilder,
    required this.isFileBusy,
    required this.onPreviewImage,
    required this.onOpenAttachment,
    required this.onDeleteAttachment,
    required this.onOpenOutput,
    required this.onShareOutput,
    required this.onDeleteOutput,
    this.assistantName = '助理',
    this.personaDraft,
    this.personaSnapshot,
    this.onConfirmPersonaDraft,
    this.confirmingPersonaDraft = false,
  });

  final ChatRequest request;
  final LiveDraft? liveDraft;
  final LiveActivity? liveActivity;
  final bool canPromoteQueued;
  final VoidCallback onPromoteQueued;
  final VoidCallback onResend;
  final Map<String, String> authHeaders;
  final String Function(String attachmentId) attachmentUrlBuilder;
  final bool Function(String fileId) isFileBusy;
  final void Function(HistoryAttachment file) onPreviewImage;
  final void Function(HistoryAttachment file) onOpenAttachment;
  final void Function(HistoryAttachment file) onDeleteAttachment;
  final void Function(OutputFileItem file) onOpenOutput;
  final void Function(OutputFileItem file) onShareOutput;
  final void Function(OutputFileItem file) onDeleteOutput;
  final String assistantName;
  final PersonaDraft? personaDraft;
  final PersonaSnapshot? personaSnapshot;
  final Future<void> Function()? onConfirmPersonaDraft;
  final bool confirmingPersonaDraft;

  void _copyText(BuildContext context, String text) {
    Clipboard.setData(ClipboardData(text: text));
    ScaffoldMessenger.of(context).showSnackBar(
      const SnackBar(
        content: Text('已复制内容'),
        duration: Duration(seconds: 1),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    final isDraftForThis = liveDraft?.requestId == request.requestId &&
        (liveDraft?.text.isNotEmpty ?? false);
    final isActivityForThis = liveActivity?.requestId == request.requestId &&
        (liveActivity?.label.isNotEmpty ?? false);

    final hasAssistantContent = request.replies.isNotEmpty ||
        isDraftForThis ||
        isActivityForThis ||
        request.isRunning ||
        request.status == 'failed' ||
        request.status == 'interrupted' ||
        request.outputs.isNotEmpty;

    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (!request.isProactive && !request.isPersonaOnboarding)
            _buildUserSection(context, p),
          if (request.insertions.isNotEmpty) ...[
            const SizedBox(height: 8),
            for (final ins in request.insertions)
              Padding(
                padding: const EdgeInsets.only(bottom: 6),
                child: Align(
                  alignment: Alignment.centerRight,
                  child: Container(
                    constraints: const BoxConstraints(maxWidth: 320),
                    padding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 8,
                    ),
                    decoration: BoxDecoration(
                      color: p.surface,
                      borderRadius: BorderRadius.circular(12),
                      border: Border.all(color: p.line),
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.end,
                      children: [
                        Text(
                          ins.status == 'pending' ? '等待插入' : '已插入回复',
                          style: TextStyle(
                            color: p.focus,
                            fontSize: 11,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                        const SizedBox(height: 2),
                        Text(
                          ins.text,
                          style: TextStyle(color: p.ink, fontSize: 14.5),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
          ],
          if (hasAssistantContent) ...[
            if (!request.isProactive) const SizedBox(height: 10),
            _buildAssistantSection(
              context,
              p,
              isDraftForThis: isDraftForThis,
              isActivityForThis: isActivityForThis,
            ),
          ],
        ],
      ),
    );
  }

  Widget _buildUserSection(BuildContext context, AppPalette p) {
    final userText = request.userText?.trim() ?? '';
    return Column(
      crossAxisAlignment: CrossAxisAlignment.end,
      children: [
        Container(
          key: Key('user_message_${request.requestId}'),
          constraints: const BoxConstraints(maxWidth: 340),
          padding: const EdgeInsets.fromLTRB(14, 10, 14, 10),
          decoration: BoxDecoration(
            color: p.tint,
            borderRadius: const BorderRadius.only(
              topLeft: Radius.circular(16),
              topRight: Radius.circular(16),
              bottomLeft: Radius.circular(16),
              bottomRight: Radius.circular(4),
            ),
            border: Border.all(color: p.line),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (request.attachments.isNotEmpty) ...[
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    for (final file in request.attachments)
                      _buildAttachmentItem(context, p, file),
                  ],
                ),
                if (userText.isNotEmpty) const SizedBox(height: 8),
              ],
              if (userText.isNotEmpty)
                SelectableText(
                  userText,
                  style: TextStyle(
                    color: p.ink,
                    fontSize: 15.5,
                    height: 1.5,
                  ),
                ),
            ],
          ),
        ),
        const SizedBox(height: 4),
        Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (request.isQueued) ...[
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                decoration: BoxDecoration(
                  color: p.surface,
                  borderRadius: BorderRadius.circular(999),
                  border: Border.all(color: p.line),
                ),
                child: Text(
                  '排队中',
                  style: TextStyle(
                    color: p.muted,
                    fontSize: 11.5,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
              const SizedBox(width: 6),
            ],
            if (canPromoteQueued) ...[
              TextButton(
                key: Key('promote_insert_${request.requestId}'),
                onPressed: onPromoteQueued,
                style: TextButton.styleFrom(
                  foregroundColor: p.focus,
                  padding: const EdgeInsets.symmetric(horizontal: 8),
                  minimumSize: const Size(0, 30),
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                child: const Text(
                  '转为插入当前回复',
                  style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600),
                ),
              ),
              const SizedBox(width: 4),
            ],
            if (userText.isNotEmpty)
              InkWell(
                borderRadius: BorderRadius.circular(6),
                onTap: () => _copyText(context, userText),
                child: Padding(
                  padding: const EdgeInsets.all(4),
                  child: Icon(Icons.copy_outlined, size: 15, color: p.muted),
                ),
              ),
            const SizedBox(width: 4),
            Text(
              formatMessageTime(request.receivedAt),
              style: TextStyle(color: p.muted, fontSize: 11.5),
            ),
          ],
        ),
      ],
    );
  }

  Widget _buildAttachmentItem(
    BuildContext context,
    AppPalette p,
    HistoryAttachment file,
  ) {
    final isImage = AttachmentUtils.isImageFormat(file.format);
    final busy = isFileBusy(file.id);

    if (isImage && !file.deleted) {
      return Stack(
        children: [
          GestureDetector(
            onTap: () => onPreviewImage(file),
            child: ClipRRect(
              borderRadius: BorderRadius.circular(10),
              child: Container(
                width: 132,
                height: 132,
                color: p.paper,
                child: Image.network(
                  attachmentUrlBuilder(file.id),
                  headers: authHeaders,
                  fit: BoxFit.cover,
                  errorBuilder: (_, _, _) => Center(
                    child: Icon(
                      Icons.broken_image_outlined,
                      color: p.muted,
                      size: 28,
                    ),
                  ),
                ),
              ),
            ),
          ),
          Positioned(
            top: 4,
            right: 4,
            child: GestureDetector(
              onTap: () => onDeleteAttachment(file),
              child: Container(
                padding: const EdgeInsets.all(4),
                decoration: BoxDecoration(
                  color: Colors.black54,
                  borderRadius: BorderRadius.circular(999),
                ),
                child: const Icon(
                  Icons.delete_outline,
                  size: 14,
                  color: Colors.white,
                ),
              ),
            ),
          ),
        ],
      );
    }

    return InkWell(
      borderRadius: BorderRadius.circular(10),
      onTap: file.deleted || busy ? null : () => onOpenAttachment(file),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
        decoration: BoxDecoration(
          color: p.paper,
          borderRadius: BorderRadius.circular(10),
          border: Border.all(color: p.line),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (busy)
              SizedBox(
                width: 16,
                height: 16,
                child: CircularProgressIndicator(
                  strokeWidth: 2,
                  color: p.action,
                ),
              )
            else
              Icon(
                isImage ? Icons.image_not_supported_outlined : Icons.description_outlined,
                size: 16,
                color: file.deleted ? p.muted : p.focus,
              ),
            const SizedBox(width: 6),
            ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 185),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(
                    file.deleted ? '${file.name}（原件已删）' : file.name,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      color: file.deleted ? p.muted : p.ink,
                      fontSize: 12.5,
                      fontWeight: FontWeight.w500,
                    ),
                  ),
                  Text(
                    AttachmentUtils.formatFileSize(file.size),
                    style: TextStyle(color: p.muted, fontSize: 11),
                  ),
                ],
              ),
            ),
            if (!file.deleted) ...[
              const SizedBox(width: 4),
              InkWell(
                borderRadius: BorderRadius.circular(999),
                onTap: () => onDeleteAttachment(file),
                child: Padding(
                  padding: const EdgeInsets.all(4),
                  child: Icon(
                    Icons.delete_outline,
                    size: 15,
                    color: p.muted,
                  ),
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }

  Widget _buildAssistantSection(
    BuildContext context,
    AppPalette p, {
    required bool isDraftForThis,
    required bool isActivityForThis,
  }) {
    final fullCopyText = [
      ...request.replies.map((r) => r.text),
      if (isDraftForThis) liveDraft!.text,
    ].where((t) => t.trim().isNotEmpty).join('\n\n');

    return Container(
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 10),
      decoration: BoxDecoration(
        color: p.paper,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(
          color: request.isProactive ? p.accent : p.line,
        ),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            assistantName,
            key: Key('assistant_message_label_${request.requestId}'),
            style: TextStyle(
              color: p.muted,
              fontSize: 11.5,
              fontWeight: FontWeight.w600,
            ),
          ),
          const SizedBox(height: 6),
          if (request.proactive != null) ...[
            Row(
              children: [
                Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 3,
                  ),
                  decoration: BoxDecoration(
                    color: request.proactive!.kind == 'scheduled_failure'
                        ? p.warningTint
                        : p.tint,
                    borderRadius: BorderRadius.circular(999),
                  ),
                  child: Text(
                    request.proactive!.badgeLabel,
                    style: TextStyle(
                      color: request.proactive!.kind == 'scheduled_failure'
                          ? p.warning
                          : p.focus,
                      fontSize: 12,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
                const Spacer(),
                Text(
                  formatMessageTime(request.receivedAt),
                  style: TextStyle(color: p.muted, fontSize: 11.5),
                ),
              ],
            ),
            const SizedBox(height: 10),
          ],
          for (var i = 0; i < request.replies.length; i++) ...[
            if (i > 0) const SizedBox(height: 10),
            MarkdownMathView(data: request.replies[i].text),
          ],
          if (isDraftForThis) ...[
            if (request.replies.isNotEmpty) const SizedBox(height: 10),
            MarkdownMathView(data: liveDraft!.text),
          ],
          if (isActivityForThis ||
              (request.isRunning &&
                  request.replies.isEmpty &&
                  !isDraftForThis)) ...[
            if (request.replies.isNotEmpty || isDraftForThis)
              const SizedBox(height: 8),
            Row(
              children: [
                SizedBox(
                  width: 14,
                  height: 14,
                  child: CircularProgressIndicator(
                    strokeWidth: 2,
                    color: p.action,
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    isActivityForThis ? liveActivity!.label : '正在回复…',
                    style: TextStyle(color: p.muted, fontSize: 13),
                  ),
                ),
              ],
            ),
          ],
          if (request.outputs.isNotEmpty) ...[
            const SizedBox(height: 10),
            Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                for (final output in request.outputs)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 8),
                    child: _buildOutputCard(p, output),
                  ),
              ],
            ),
          ],
          if (personaDraft != null) ...[
            const SizedBox(height: 10),
            PersonaDraftCard(
              draft: personaDraft!,
              snapshot: personaSnapshot,
              confirming: confirmingPersonaDraft,
              onConfirm: onConfirmPersonaDraft ?? () async {},
            ),
          ],
          if (request.status == 'failed' ||
              request.status == 'interrupted') ...[
            const SizedBox(height: 10),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
              decoration: BoxDecoration(
                color: p.warningTint,
                borderRadius: BorderRadius.circular(8),
                border: Border.all(color: p.warning),
              ),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      request.errorSummary ??
                          (request.status == 'interrupted'
                              ? '本次回复已中断。'
                              : '回复失败，请重试。'),
                      style: TextStyle(color: p.warning, fontSize: 13),
                    ),
                  ),
                  if (request.isResendable) ...[
                    const SizedBox(width: 8),
                    TextButton(
                      key: Key('resend_${request.requestId}'),
                      onPressed: onResend,
                      style: TextButton.styleFrom(
                        foregroundColor: p.warning,
                        padding: const EdgeInsets.symmetric(horizontal: 8),
                        minimumSize: const Size(0, 32),
                      ),
                      child: const Text(
                        '重新发送',
                        style: TextStyle(fontWeight: FontWeight.w600),
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ],
          if (fullCopyText.isNotEmpty ||
              request.modelName != null ||
              request.durationMs != null) ...[
            const SizedBox(height: 8),
            Row(
              children: [
                if (fullCopyText.isNotEmpty)
                  InkWell(
                    borderRadius: BorderRadius.circular(6),
                    onTap: () => _copyText(context, fullCopyText),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 4,
                        vertical: 4,
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Icon(Icons.copy_outlined, size: 15, color: p.muted),
                          const SizedBox(width: 4),
                          Text(
                            '复制',
                            style: TextStyle(color: p.muted, fontSize: 12),
                          ),
                        ],
                      ),
                    ),
                  ),
                const Spacer(),
                if (request.modelName != null || request.durationMs != null)
                  Flexible(
                    child: Text(
                      [
                        if (request.modelName != null &&
                            request.modelName!.isNotEmpty)
                          request.modelName!,
                        if (request.durationMs != null &&
                            request.durationMs! > 0)
                          formatDurationMs(request.durationMs!),
                      ].join(' · '),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(color: p.muted, fontSize: 11.5),
                    ),
                  ),
              ],
            ),
          ],
        ],
      ),
    );
  }

  Widget _buildOutputCard(AppPalette p, OutputFileItem output) {
    final busy = isFileBusy(output.id);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      decoration: BoxDecoration(
        color: p.surface,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: p.line),
      ),
      child: Row(
        children: [
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 4),
            decoration: BoxDecoration(
              color: p.tint,
              borderRadius: BorderRadius.circular(6),
            ),
            child: Text(
              output.format.toUpperCase(),
              style: TextStyle(
                color: p.focus,
                fontSize: 11,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  output.deleted ? '${output.name}（原件已删）' : output.name,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    color: output.deleted ? p.muted : p.ink,
                    fontSize: 13.5,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                Text(
                  AttachmentUtils.formatFileSize(output.size),
                  style: TextStyle(color: p.muted, fontSize: 11.5),
                ),
              ],
            ),
          ),
          if (busy)
            SizedBox(
              width: 18,
              height: 18,
              child: CircularProgressIndicator(
                strokeWidth: 2,
                color: p.action,
              ),
            )
          else if (!output.deleted) ...[
            TextButton(
              onPressed: () => onOpenOutput(output),
              style: TextButton.styleFrom(
                foregroundColor: p.focus,
                padding: const EdgeInsets.symmetric(horizontal: 8),
                minimumSize: const Size(0, 34),
              ),
              child: const Text('打开'),
            ),
            IconButton(
              tooltip: '分享或保存',
              onPressed: () => onShareOutput(output),
              icon: Icon(Icons.share_outlined, size: 18, color: p.muted),
              visualDensity: VisualDensity.compact,
            ),
            IconButton(
              tooltip: '删除产出文件原件',
              onPressed: () => onDeleteOutput(output),
              icon: Icon(Icons.delete_outline, size: 18, color: p.muted),
              visualDensity: VisualDensity.compact,
            ),
          ],
        ],
      ),
    );
  }
}
