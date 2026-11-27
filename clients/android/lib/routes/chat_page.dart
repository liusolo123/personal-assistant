import 'package:material_ui/material_ui.dart';
import 'package:go_router/go_router.dart';
import 'package:provider/provider.dart';

import '../common/app_config.dart';
import '../common/app_theme.dart';
import '../states/auth_state.dart';
import '../widgets/app_banner.dart';

class ChatPage extends StatefulWidget {
  const ChatPage({
    super.key,
    required this.threadId,
  });

  final String threadId;

  @override
  State<ChatPage> createState() => _ChatPageState();
}

class _ChatPageState extends State<ChatPage> {
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      context.read<AuthState>().verifySession();
    });
  }

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    final auth = context.watch<AuthState>();
    final session = auth.session;
    final verified = auth.verifiedSession;
    final title = widget.threadId == AppConfig.mainThreadId
        ? '主会话'
        : '会话 · ${widget.threadId}';

    return Scaffold(
      appBar: AppBar(
        title: Text(title),
        actions: [
          if (session != null)
            Padding(
              padding: const EdgeInsets.only(right: 4),
              child: Center(
                child: Container(
                  padding:
                      const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                  decoration: BoxDecoration(
                    color: p.tint,
                    borderRadius: BorderRadius.circular(999),
                  ),
                  child: Text(
                    session.username,
                    style: TextStyle(
                      color: p.focus,
                      fontSize: 12.5,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
              ),
            ),
          IconButton(
            key: const Key('open_settings_button'),
            tooltip: '设置',
            onPressed: () => context.push('/settings'),
            icon: const Icon(Icons.settings_outlined),
          ),
        ],
      ),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          Card(
            child: Padding(
              padding: const EdgeInsets.all(18),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    '当前登录状态',
                    style: TextStyle(
                      color: p.ink,
                      fontSize: 16,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(height: 12),
                  _InfoRow(label: '账号', value: session?.username ?? '-'),
                  const SizedBox(height: 8),
                  _InfoRow(label: '设备名称', value: session?.deviceName ?? '-'),
                  const SizedBox(height: 8),
                  _InfoRow(label: '服务地址', value: session?.serverUrl ?? '-'),
                  const SizedBox(height: 8),
                  _InfoRow(label: '会话路由', value: '/chat/${widget.threadId}'),
                ],
              ),
            ),
          ),
          const SizedBox(height: 14),
          Card(
            child: Padding(
              padding: const EdgeInsets.all(18),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Expanded(
                        child: Text(
                          '服务端会话校验',
                          style: TextStyle(
                            color: p.ink,
                            fontSize: 16,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ),
                      TextButton.icon(
                        key: const Key('verify_session_button'),
                        onPressed:
                            auth.verifyingSession ? null : auth.verifySession,
                        icon: const Icon(Icons.refresh, size: 18),
                        label: const Text('重新校验'),
                      ),
                    ],
                  ),
                  const SizedBox(height: 10),
                  if (auth.verifyingSession)
                    Row(
                      children: [
                        SizedBox(
                          width: 16,
                          height: 16,
                          child: CircularProgressIndicator(
                            strokeWidth: 2,
                            color: p.action,
                          ),
                        ),
                        const SizedBox(width: 10),
                        Text(
                          '正在验证 /api/client/v1/session...',
                          style: TextStyle(color: p.muted, fontSize: 13.5),
                        ),
                      ],
                    )
                  else if (auth.sessionError != null)
                    AppBanner(
                      message: auth.sessionError!,
                      isError: true,
                    )
                  else if (verified != null)
                    AppBanner(
                      message:
                          '已通过 /api/client/v1/session 校验（账号：${verified.username}，设备 ID：${verified.deviceId}）。',
                    )
                  else
                    AppBanner(
                      message: '尚未校验服务端会话，点击右上角重试。',
                    ),
                ],
              ),
            ),
          ),
          const SizedBox(height: 14),
          Card(
            child: Padding(
              padding: const EdgeInsets.all(18),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    '聊天界面占位（模块 01）',
                    style: TextStyle(
                      color: p.ink,
                      fontSize: 16,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(height: 8),
                  Text(
                    '当前版本已完成设备令牌登录、Android Keystore 持久化与设置页设备管理。流式聊天、Markdown/公式渲染与本地缓存将在模块 02 接入。',
                    style: TextStyle(
                      color: p.muted,
                      fontSize: 13.5,
                      height: 1.5,
                    ),
                  ),
                  const SizedBox(height: 14),
                  OutlinedButton.icon(
                    onPressed: () => context.push('/settings'),
                    icon: const Icon(Icons.devices_outlined, size: 18),
                    label: const Text('前往设置与设备管理'),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _InfoRow extends StatelessWidget {
  const _InfoRow({
    required this.label,
    required this.value,
  });

  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        SizedBox(
          width: 72,
          child: Text(
            label,
            style: TextStyle(color: p.muted, fontSize: 13.5),
          ),
        ),
        const SizedBox(width: 8),
        Expanded(
          child: Text(
            value,
            style: TextStyle(
              color: p.ink,
              fontSize: 13.5,
              fontWeight: FontWeight.w500,
            ),
          ),
        ),
      ],
    );
  }
}
