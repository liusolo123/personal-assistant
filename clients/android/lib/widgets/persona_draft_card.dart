import 'package:material_ui/material_ui.dart';

import '../common/app_theme.dart';
import '../models/persona_models.dart';

/// Renders a persona draft the assistant proposed during onboarding.
class PersonaDraftCard extends StatelessWidget {
  const PersonaDraftCard({
    super.key,
    required this.draft,
    required this.snapshot,
    required this.onConfirm,
    this.confirming = false,
  });

  final PersonaDraft draft;
  final PersonaSnapshot? snapshot;
  final Future<void> Function() onConfirm;
  final bool confirming;

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    final canConfirm = draft.isConfirmable && !confirming;
    final statusColor = draft.isConfirmed
        ? const Color(0xFF2E9E5B)
        : draft.isPending
            ? p.focus
            : p.muted;
    final defaultName = snapshot?.defaultAssistantName.trim().isNotEmpty == true
        ? snapshot!.defaultAssistantName.trim()
        : defaultPersonaAssistantName;
    final fields = draft.fields;
    final presetText = fields.stylePresets
        .map((id) => snapshot?.presetLabel(id) ?? id)
        .join('、');
    final styleText = [presetText, fields.styleNotes]
        .where((text) => text.isNotEmpty)
        .join('；');
    final allEmpty =
        fields.userAddress.isEmpty &&
        fields.assistantName.isEmpty &&
        styleText.isEmpty &&
        fields.basePersona.isEmpty;

    return Container(
      key: Key('persona_draft_card_${draft.id}'),
      padding: const EdgeInsets.fromLTRB(12, 10, 12, 12),
      decoration: BoxDecoration(
        color: p.surface,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: draft.isPending ? p.focus : p.line),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(
                Icons.assignment_outlined,
                size: 16,
                color: draft.isPending ? p.focus : p.muted,
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  '角色设定草案',
                  style: TextStyle(
                    color: p.ink,
                    fontSize: 13.5,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
              if (!draft.isPending)
                Container(
                  padding:
                      const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                  decoration: BoxDecoration(
                    color: p.paper,
                    borderRadius: BorderRadius.circular(999),
                    border: Border.all(color: statusColor),
                  ),
                  child: Text(
                    draft.statusLabel,
                    key: Key('persona_draft_status_${draft.id}'),
                    style: TextStyle(
                      color: statusColor,
                      fontSize: 11,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
            ],
          ),
          const SizedBox(height: 8),
          if (draft.keepDefault || allEmpty)
            Text(
              '沿用默认 $defaultName 设定',
              style: TextStyle(color: p.ink, fontSize: 13.5),
            )
          else
            Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                _previewRow(
                  p,
                  '对你的称呼',
                  fields.userAddress.isEmpty ? '未设置' : fields.userAddress,
                  fallback: fields.userAddress.isEmpty,
                ),
                _previewRow(
                  p,
                  '助理的称呼',
                  fields.assistantName.isEmpty
                      ? '$defaultName（默认）'
                      : fields.assistantName,
                  fallback: fields.assistantName.isEmpty,
                ),
                _previewRow(
                  p,
                  '回复风格',
                  styleText.isEmpty ? '沿用默认' : styleText,
                  fallback: styleText.isEmpty,
                ),
                _previewRow(
                  p,
                  '基础角色设定',
                  fields.basePersona.isEmpty ? '沿用默认' : fields.basePersona,
                  fallback: fields.basePersona.isEmpty,
                ),
              ],
            ),
          if (draft.isPending) ...[
            const SizedBox(height: 8),
            Text(
              '确认后生效，并永久锁定为仅在界面手动编辑。',
              style: TextStyle(color: p.muted, fontSize: 11.5, height: 1.4),
            ),
            const SizedBox(height: 8),
            Align(
              alignment: Alignment.centerRight,
              child: FilledButton(
                key: Key('persona_draft_confirm_${draft.id}'),
                onPressed: canConfirm ? onConfirm : null,
                style: FilledButton.styleFrom(
                  minimumSize: const Size(0, 36),
                  padding: const EdgeInsets.symmetric(horizontal: 14),
                ),
                child: confirming
                    ? const SizedBox(
                        width: 16,
                        height: 16,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : const Text('确认保存'),
              ),
            ),
          ],
        ],
      ),
    );
  }

  Widget _previewRow(
    AppPalette p,
    String label,
    String value, {
    required bool fallback,
  }) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 3),
      child: RichText(
        text: TextSpan(
          style: TextStyle(
            color: p.muted,
            fontSize: 12.5,
            height: 1.4,
          ),
          children: [
            TextSpan(text: '$label：'),
            TextSpan(
              text: value,
              style: TextStyle(
                color: fallback ? p.muted : p.ink,
                fontWeight: fallback ? FontWeight.w400 : FontWeight.w500,
              ),
            ),
          ],
        ),
      ),
    );
  }
}