import 'dart:async';

import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../common/app_config.dart';
import '../common/app_theme.dart';
import '../models/voice_models.dart';
import '../states/directory_state.dart';
import '../states/voice_call_state.dart';
import '../widgets/app_banner.dart';

class VoiceCallPage extends StatefulWidget {
  const VoiceCallPage({
    super.key,
    required this.threadId,
  });

  final String threadId;

  @override
  State<VoiceCallPage> createState() => _VoiceCallPageState();
}

class _VoiceCallPageState extends State<VoiceCallPage>
    with WidgetsBindingObserver {
  final ScrollController _transcriptScroll = ScrollController();
  int _lastTranscriptSignature = 0;
  bool _exiting = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      final directory = context.read<DirectoryState>();
      final thread = directory.threadById(widget.threadId);
      final title = thread?.title ??
          (widget.threadId == AppConfig.mainThreadId ? '主会话' : '旁聊');
      unawaited(
        context.read<VoiceCallState>().startCall(
          threadId: widget.threadId,
          threadTitle: title,
          voice: directory.voiceStatus.defaultVoice,
        ),
      );
    });
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (!mounted) return;
    context.read<VoiceCallState>().onAppLifecycleChanged(state);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _transcriptScroll.dispose();
    super.dispose();
  }

  Future<void> _hangUpAndExit() async {
    if (_exiting) return;
    setState(() {
      _exiting = true;
    });
    await context.read<VoiceCallState>().endCall();
    if (!mounted) return;
    if (context.canPop()) {
      context.pop();
    } else {
      context.go('/chat/${widget.threadId}');
    }
  }

  void _scrollTranscriptsToBottom() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_transcriptScroll.hasClients) return;
      _transcriptScroll.animateTo(
        _transcriptScroll.position.maxScrollExtent,
        duration: const Duration(milliseconds: 160),
        curve: Curves.easeOut,
      );
    });
  }

  String _phaseLabel(VoiceCallState voice) {
    if (voice.waitingForExistingRequest) {
      return '正在处理上一条消息…';
    }
    if (voice.phase == VoiceCallPhase.reconnecting) {
      final attempt = voice.reconnectAttempt > 0 ? voice.reconnectAttempt : 1;
      return '网络波动，重连中（$attempt/${voice.maxReconnectAttempts}）…';
    }
    if (voice.muted && voice.phase == VoiceCallPhase.listening) {
      return '已静音';
    }
    switch (voice.phase) {
      case VoiceCallPhase.idle:
        return '准备中';
      case VoiceCallPhase.connecting:
        return '正在连接语音…';
      case VoiceCallPhase.reconnecting:
        return '正在重连…';
      case VoiceCallPhase.listening:
        return '正在聆听…';
      case VoiceCallPhase.thinking:
        return '正在思考…';
      case VoiceCallPhase.speaking:
        return '正在播报…（开口可随时打断）';
      case VoiceCallPhase.ended:
        return '通话已结束';
      case VoiceCallPhase.error:
        return '通话已中断';
    }
  }

  String _formatElapsed(Duration d) {
    final minutes = d.inMinutes.remainder(60).toString().padLeft(2, '0');
    final seconds = d.inSeconds.remainder(60).toString().padLeft(2, '0');
    if (d.inHours > 0) {
      return '${d.inHours}:$minutes:$seconds';
    }
    return '$minutes:$seconds';
  }

  IconData _audioRouteIcon(String route) {
    switch (route) {
      case 'bluetooth':
        return Icons.bluetooth_audio_rounded;
      case 'wired':
        return Icons.headset_mic_rounded;
      case 'speaker':
        return Icons.volume_up_rounded;
      default:
        return Icons.hearing_rounded;
    }
  }

  String _audioRouteLabel(String route) {
    switch (route) {
      case 'bluetooth':
        return '蓝牙耳机';
      case 'wired':
        return '耳机';
      case 'speaker':
        return '扬声器';
      default:
        return '听筒';
    }
  }

  @override
  Widget build(BuildContext context) {
    final palette = AppTheme.paletteOf(context);
    final voice = context.watch<VoiceCallState>();

    final signature = Object.hash(
      voice.transcripts.length,
      voice.liveUserText,
      voice.liveAssistantText,
    );
    if (signature != _lastTranscriptSignature) {
      _lastTranscriptSignature = signature;
      _scrollTranscriptsToBottom();
    }

    final hasLiveItems =
        (voice.liveUserText != null && voice.liveUserText!.isNotEmpty) ||
        (voice.liveAssistantText != null &&
            voice.liveAssistantText!.isNotEmpty);

    return PopScope(
      canPop: _exiting,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop) {
          unawaited(_hangUpAndExit());
        }
      },
      child: Scaffold(
        backgroundColor: palette.sidebar,
        body: SafeArea(
          child: Column(
            children: [
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 12, 16, 8),
                child: Row(
                  children: [
                    IconButton(
                      tooltip: '结束并返回',
                      onPressed: _hangUpAndExit,
                      icon: Icon(Icons.keyboard_arrow_down_rounded,
                          color: palette.ink),
                    ),
                    const SizedBox(width: 4),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            voice.threadTitle,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              color: palette.ink,
                              fontSize: 16,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                          const SizedBox(height: 2),
                          Text(
                            _phaseLabel(voice),
                            key: const Key('voice_phase_label'),
                            style: TextStyle(
                              color: voice.phase == VoiceCallPhase.error ||
                                      voice.phase == VoiceCallPhase.reconnecting
                                  ? palette.warning
                                  : palette.muted,
                              fontSize: 12.5,
                            ),
                          ),
                        ],
                      ),
                    ),
                    if (voice.isActive)
                      Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 10,
                          vertical: 4,
                        ),
                        decoration: BoxDecoration(
                          color: palette.paper,
                          borderRadius: BorderRadius.circular(999),
                          border: Border.all(color: palette.line),
                        ),
                        child: Text(
                          _formatElapsed(voice.elapsed),
                          style: TextStyle(
                            color: palette.muted,
                            fontSize: 12,
                            fontFeatures: const [FontFeature.tabularFigures()],
                          ),
                        ),
                      ),
                  ],
                ),
              ),
              if (voice.waitingForExistingRequest)
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
                  child: Container(
                    key: const Key('voice_busy_thread_banner'),
                    padding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 10,
                    ),
                    decoration: BoxDecoration(
                      color: palette.tint,
                      borderRadius: BorderRadius.circular(12),
                      border: Border.all(color: palette.line),
                    ),
                    child: Row(
                      children: [
                        Icon(
                          Icons.hourglass_top_rounded,
                          size: 18,
                          color: palette.focus,
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            '当前会话正在处理上一条消息，可等待完成或手动打断接管。',
                            style: TextStyle(
                              color: palette.ink,
                              fontSize: 12.5,
                              height: 1.35,
                            ),
                          ),
                        ),
                        const SizedBox(width: 8),
                        TextButton(
                          key: const Key('voice_takeover_button'),
                          onPressed: voice.takeOverBusyThread,
                          style: TextButton.styleFrom(
                            foregroundColor: palette.focus,
                            padding: const EdgeInsets.symmetric(
                              horizontal: 10,
                              vertical: 6,
                            ),
                            minimumSize: Size.zero,
                            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          ),
                          child: const Text('打断接管'),
                        ),
                      ],
                    ),
                  ),
                ),
              if (voice.errorMessage != null)
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
                  child: AppBanner(
                    message: voice.errorMessage!,
                    isError: true,
                    trailing: IconButton(
                      tooltip: '关闭提示',
                      onPressed: voice.clearError,
                      icon: Icon(Icons.close, size: 18, color: palette.warning),
                    ),
                  ),
                ),
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 14),
                child: Column(
                  children: [
                    _VoiceWaveformOrb(
                      phase: voice.phase,
                      level: voice.audioLevel,
                      muted: voice.muted,
                      palette: palette,
                    ),
                    if (voice.activityLabel != null) ...[
                      const SizedBox(height: 12),
                      Container(
                        key: const Key('voice_activity_badge'),
                        padding: const EdgeInsets.symmetric(
                          horizontal: 12,
                          vertical: 6,
                        ),
                        decoration: BoxDecoration(
                          color: palette.tint,
                          borderRadius: BorderRadius.circular(999),
                          border: Border.all(color: palette.line),
                        ),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            SizedBox(
                              width: 12,
                              height: 12,
                              child: CircularProgressIndicator(
                                strokeWidth: 1.8,
                                color: palette.focus,
                              ),
                            ),
                            const SizedBox(width: 8),
                            Text(
                              voice.activityLabel!,
                              style: TextStyle(
                                color: palette.focus,
                                fontSize: 12.5,
                                fontWeight: FontWeight.w500,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ],
                  ],
                ),
              ),
              Expanded(
                child: Container(
                  margin: const EdgeInsets.symmetric(horizontal: 16),
                  decoration: BoxDecoration(
                    color: palette.paper,
                    borderRadius: BorderRadius.circular(18),
                    border: Border.all(color: palette.line),
                  ),
                  child: voice.transcripts.isEmpty && !hasLiveItems
                      ? Center(
                          child: Padding(
                            padding: const EdgeInsets.all(24),
                            child: Text(
                              voice.phase == VoiceCallPhase.connecting
                                  ? '正在建立实时语音通道…'
                                  : '直接开口说话即可开始对话，字幕会实时显示在这里。',
                              textAlign: TextAlign.center,
                              style: TextStyle(
                                color: palette.muted,
                                fontSize: 14,
                              ),
                            ),
                          ),
                        )
                      : ListView(
                          controller: _transcriptScroll,
                          padding: const EdgeInsets.all(14),
                          children: [
                            for (final item in voice.transcripts)
                              _TranscriptBubble(
                                role: item.role,
                                text: item.text,
                                interrupted: item.interrupted,
                                live: false,
                                palette: palette,
                              ),
                            if (voice.liveUserText != null &&
                                voice.liveUserText!.isNotEmpty)
                              _TranscriptBubble(
                                key: const Key('voice_live_user_subtitle'),
                                role: VoiceSpeakerRole.user,
                                text: voice.liveUserText!,
                                interrupted: false,
                                live: true,
                                palette: palette,
                              ),
                            if (voice.liveAssistantText != null &&
                                voice.liveAssistantText!.isNotEmpty)
                              _TranscriptBubble(
                                key: const Key('voice_live_assistant_subtitle'),
                                role: VoiceSpeakerRole.assistant,
                                text: voice.liveAssistantText!,
                                interrupted: false,
                                live: true,
                                palette: palette,
                              ),
                          ],
                        ),
                ),
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(20, 18, 20, 22),
                child: Row(
                  mainAxisAlignment: MainAxisAlignment.spaceEvenly,
                  children: [
                    _CallControlButton(
                      buttonKey: const Key('voice_mute_button'),
                      icon: voice.muted
                          ? Icons.mic_off_rounded
                          : Icons.mic_rounded,
                      label: voice.muted ? '取消静音' : '静音',
                      active: voice.muted,
                      enabled: voice.isActive,
                      onPressed: voice.toggleMute,
                      palette: palette,
                    ),
                    _CallControlButton(
                      buttonKey: const Key('voice_speaker_button'),
                      icon: _audioRouteIcon(voice.audioRoute),
                      label: _audioRouteLabel(voice.audioRoute),
                      active: voice.speakerphone ||
                          voice.audioRoute == 'bluetooth' ||
                          voice.audioRoute == 'wired',
                      enabled: voice.isActive,
                      onPressed: voice.toggleSpeakerphone,
                      palette: palette,
                    ),
                    _CallControlButton(
                      buttonKey: const Key('voice_interrupt_button'),
                      icon: Icons.stop_rounded,
                      label: '打断',
                      active: voice.canInterrupt,
                      enabled: voice.canInterrupt,
                      onPressed: voice.manualInterrupt,
                      palette: palette,
                    ),
                    _CallControlButton(
                      buttonKey: const Key('voice_hangup_button'),
                      icon: Icons.call_end_rounded,
                      label: '挂断',
                      danger: true,
                      enabled: true,
                      onPressed: _hangUpAndExit,
                      palette: palette,
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _VoiceWaveformOrb extends StatelessWidget {
  const _VoiceWaveformOrb({
    required this.phase,
    required this.level,
    required this.muted,
    required this.palette,
  });

  final VoiceCallPhase phase;
  final double level;
  final bool muted;
  final AppPalette palette;

  @override
  Widget build(BuildContext context) {
    final activeLevel = muted ? 0.0 : level.clamp(0.0, 1.0);
    final Color ringColor;
    final IconData icon;
    switch (phase) {
      case VoiceCallPhase.speaking:
        ringColor = palette.action;
        icon = Icons.graphic_eq_rounded;
      case VoiceCallPhase.thinking:
        ringColor = palette.accent;
        icon = Icons.auto_awesome_rounded;
      case VoiceCallPhase.error:
        ringColor = palette.warning;
        icon = Icons.error_outline_rounded;
      case VoiceCallPhase.reconnecting:
        ringColor = palette.warning;
        icon = Icons.wifi_find_rounded;
      default:
        ringColor = muted ? palette.muted : palette.focus;
        icon = muted ? Icons.mic_off_rounded : Icons.mic_rounded;
    }

    const multipliers = [0.45, 0.78, 1.0, 0.78, 0.45];

    return Column(
      children: [
        AnimatedContainer(
          duration: const Duration(milliseconds: 90),
          width: 78 + activeLevel * 18,
          height: 78 + activeLevel * 18,
          decoration: BoxDecoration(
            shape: BoxShape.circle,
            color: ringColor.withValues(alpha: 0.14),
            border: Border.all(
              color: ringColor.withValues(alpha: 0.55),
              width: 2,
            ),
          ),
          alignment: Alignment.center,
          child: Container(
            width: 58,
            height: 58,
            decoration: BoxDecoration(
              shape: BoxShape.circle,
              color: ringColor,
            ),
            child: Icon(icon, color: palette.actionInk, size: 28),
          ),
        ),
        const SizedBox(height: 12),
        SizedBox(
          height: 22,
          child: Row(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.center,
            children: [
              for (final m in multipliers)
                AnimatedContainer(
                  duration: const Duration(milliseconds: 80),
                  margin: const EdgeInsets.symmetric(horizontal: 3),
                  width: 4,
                  height: (6 + activeLevel * 16 * m).clamp(4.0, 22.0),
                  decoration: BoxDecoration(
                    color: ringColor.withValues(alpha: 0.8),
                    borderRadius: BorderRadius.circular(4),
                  ),
                ),
            ],
          ),
        ),
      ],
    );
  }
}

class _TranscriptBubble extends StatelessWidget {
  const _TranscriptBubble({
    super.key,
    required this.role,
    required this.text,
    required this.interrupted,
    required this.live,
    required this.palette,
  });

  final VoiceSpeakerRole role;
  final String text;
  final bool interrupted;
  final bool live;
  final AppPalette palette;

  @override
  Widget build(BuildContext context) {
    final isUser = role == VoiceSpeakerRole.user;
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
                isUser ? '我' : '助理',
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

class _CallControlButton extends StatelessWidget {
  const _CallControlButton({
    required this.buttonKey,
    required this.icon,
    required this.label,
    required this.enabled,
    required this.onPressed,
    required this.palette,
    this.active = false,
    this.danger = false,
  });

  final Key buttonKey;
  final IconData icon;
  final String label;
  final bool enabled;
  final bool active;
  final bool danger;
  final VoidCallback onPressed;
  final AppPalette palette;

  @override
  Widget build(BuildContext context) {
    final Color bg;
    final Color fg;
    if (danger) {
      bg = palette.warning;
      fg = Colors.white;
    } else if (!enabled) {
      bg = palette.surface;
      fg = palette.muted.withValues(alpha: 0.45);
    } else if (active) {
      bg = palette.tint;
      fg = palette.focus;
    } else {
      bg = palette.paper;
      fg = palette.ink;
    }

    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        IconButton(
          key: buttonKey,
          tooltip: label,
          onPressed: enabled ? onPressed : null,
          style: IconButton.styleFrom(
            backgroundColor: bg,
            foregroundColor: fg,
            disabledBackgroundColor: bg,
            disabledForegroundColor: fg,
            fixedSize: const Size(56, 56),
            shape: CircleBorder(
              side: danger
                  ? BorderSide.none
                  : BorderSide(color: active ? palette.focus : palette.line),
            ),
          ),
          icon: Icon(icon, size: 24),
        ),
        const SizedBox(height: 6),
        Text(
          label,
          style: TextStyle(
            color: enabled || danger ? palette.muted : palette.muted.withValues(alpha: 0.5),
            fontSize: 12,
          ),
        ),
      ],
    );
  }
}
