import 'package:material_ui/material_ui.dart';

import '../common/app_theme.dart';
import '../models/voice_models.dart';

/// One subtitle line in the voice call transcript, labelled with the
/// account's configured assistant name instead of the generic「助理」.
class VoiceTranscriptBubble extends StatelessWidget {
  const VoiceTranscriptBubble({
    super.key,
    required this.role,
    required this.text,
    required this.interrupted,
    required this.live,
    required this.palette,
    required this.assistantName,
  });

  final VoiceSpeakerRole role;
  final String text;
  final bool interrupted;
  final bool live;
  final AppPalette palette;
  final String assistantName;

  @override
  Widget build(BuildContext context) {
    final isUser = role == VoiceSpeakerRole.user;
    final label = isUser ? '我' : assistantName;
    return Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: Align(
        alignment: isUser ? Alignment.centerRight : Alignment.centerLeft,
        child: Container(
          constraints: const BoxConstraints(maxWidth: 280),
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
          decoration: BoxDecoration(
            color: isUser ? palette.tint : palette.surface,
            borderRadius: BorderRadius.circular(14),
            border: Border.all(
              color: live ? palette.focus : palette.line,
            ),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                label,
                key: Key(isUser ? 'voice_label_user' : 'voice_label_assistant'),
                style: TextStyle(
                  color: palette.muted,
                  fontSize: 11,
                  fontWeight: FontWeight.w600,
                ),
              ),
              const SizedBox(height: 3),
              Text(
                interrupted ? '$text（已打断）' : text,
                style: TextStyle(
                  color: palette.ink,
                  fontSize: 14,
                  height: 1.4,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}