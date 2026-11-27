import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../common/api_client.dart';
import '../common/app_config.dart';
import '../common/app_theme.dart';
import '../common/device_name.dart';
import '../states/auth_state.dart';
import '../widgets/app_banner.dart';
import '../widgets/clio_mark.dart';

class LoginPage extends StatefulWidget {
  const LoginPage({
    super.key,
    this.deviceNameProvider = const DeviceNameProvider(),
  });

  final DeviceNameProvider deviceNameProvider;

  @override
  State<LoginPage> createState() => _LoginPageState();
}

class _LoginPageState extends State<LoginPage> {
  final _formKey = GlobalKey<FormState>();
  final _usernameController = TextEditingController();
  final _passwordController = TextEditingController();
  final _deviceNameController = TextEditingController();
  late final TextEditingController _serverUrlController;

  bool _obscurePassword = true;
  bool _showServerField = false;
  bool _submitting = false;
  bool _deviceNameEdited = false;
  String? _errorMessage;

  @override
  void initState() {
    super.initState();
    final initialUrl = context.read<AuthState>().serverUrl;
    _serverUrlController = TextEditingController(text: initialUrl);
    _loadDefaultDeviceName();
  }

  Future<void> _loadDefaultDeviceName() async {
    final name = await widget.deviceNameProvider.getDeviceName();
    if (!mounted || _deviceNameEdited) return;
    if (_deviceNameController.text.isEmpty) {
      _deviceNameController.text = name;
    }
  }

  @override
  void dispose() {
    _usernameController.dispose();
    _passwordController.dispose();
    _deviceNameController.dispose();
    _serverUrlController.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    if (_submitting) return;
    final valid = _formKey.currentState?.validate() ?? false;
    if (!valid) return;

    final urlError = AppConfig.validateServerUrl(_serverUrlController.text);
    if (urlError != null) {
      setState(() {
        _showServerField = true;
        _errorMessage = urlError;
      });
      return;
    }

    setState(() {
      _submitting = true;
      _errorMessage = null;
    });
    final auth = context.read<AuthState>();
    auth.clearNotice();

    try {
      await auth.login(
        serverUrl: _serverUrlController.text,
        username: _usernameController.text,
        password: _passwordController.text,
        deviceName: _deviceNameController.text,
      );
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _errorMessage = e.message;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _errorMessage = '登录失败，请稍后重试。';
      });
    } finally {
      if (mounted) {
        setState(() {
          _submitting = false;
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    final notice = context.watch<AuthState>().notice;
    final displayServerUrl =
        AppConfig.normalizeServerUrl(_serverUrlController.text);

    return Scaffold(
      body: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 24),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 420),
              child: Card(
                child: Padding(
                  padding: const EdgeInsets.all(22),
                  child: Form(
                    key: _formKey,
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Row(
                          children: [
                            Container(
                              width: 42,
                              height: 42,
                              decoration: BoxDecoration(
                                color: p.ink,
                                borderRadius: BorderRadius.circular(12),
                              ),
                              alignment: Alignment.center,
                              child: ClioMark(
                                size: 30,
                                color: p.paper,
                              ),
                            ),
                            const SizedBox(width: 12),
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    'Clio',
                                    style: TextStyle(
                                      color: p.ink,
                                      fontSize: 20,
                                      fontWeight: FontWeight.w700,
                                    ),
                                  ),
                                  Text(
                                    '使用设备令牌登录当前手机',
                                    style: TextStyle(
                                      color: p.muted,
                                      fontSize: 13,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 20),
                        if (notice != null) ...[
                          AppBanner(message: notice),
                          const SizedBox(height: 14),
                        ],
                        if (_errorMessage != null) ...[
                          AppBanner(message: _errorMessage!, isError: true),
                          const SizedBox(height: 14),
                        ],
                        TextFormField(
                          key: const Key('login_username'),
                          controller: _usernameController,
                          enabled: !_submitting,
                          textInputAction: TextInputAction.next,
                          autofillHints: const [AutofillHints.username],
                          decoration: const InputDecoration(
                            labelText: '账号',
                            hintText: '输入账号名',
                            prefixIcon: Icon(Icons.person_outline),
                          ),
                          validator: (value) {
                            final trimmed = value?.trim() ?? '';
                            if (trimmed.isEmpty) return '请输入账号';
                            if (trimmed.length > 64) return '账号长度不能超过 64 位';
                            return null;
                          },
                        ),
                        const SizedBox(height: 14),
                        TextFormField(
                          key: const Key('login_password'),
                          controller: _passwordController,
                          enabled: !_submitting,
                          obscureText: _obscurePassword,
                          textInputAction: TextInputAction.next,
                          autofillHints: const [AutofillHints.password],
                          decoration: InputDecoration(
                            labelText: '密码',
                            hintText: '输入账号密码',
                            prefixIcon: const Icon(Icons.lock_outline),
                            suffixIcon: IconButton(
                              tooltip: _obscurePassword ? '显示密码' : '隐藏密码',
                              onPressed: () {
                                setState(() {
                                  _obscurePassword = !_obscurePassword;
                                });
                              },
                              icon: Icon(
                                _obscurePassword
                                    ? Icons.visibility_outlined
                                    : Icons.visibility_off_outlined,
                              ),
                            ),
                          ),
                          validator: (value) {
                            if (value == null || value.isEmpty) return '请输入密码';
                            return null;
                          },
                        ),
                        const SizedBox(height: 14),
                        TextFormField(
                          key: const Key('login_device_name'),
                          controller: _deviceNameController,
                          enabled: !_submitting,
                          textInputAction: TextInputAction.done,
                          maxLength: AppConfig.maxDeviceNameLength,
                          onChanged: (_) => _deviceNameEdited = true,
                          onFieldSubmitted: (_) => _submit(),
                          decoration: const InputDecoration(
                            labelText: '设备名称',
                            hintText: '例如 Xiaomi 13',
                            prefixIcon: Icon(Icons.phone_android_outlined),
                            counterText: '',
                          ),
                          validator: (value) {
                            final trimmed = value?.trim() ?? '';
                            if (trimmed.isEmpty) return '请输入设备名称';
                            if (trimmed.length > AppConfig.maxDeviceNameLength) {
                              return '设备名称不能超过 ${AppConfig.maxDeviceNameLength} 个字符';
                            }
                            return null;
                          },
                        ),
                        const SizedBox(height: 8),
                        InkWell(
                          key: const Key('toggle_server_url'),
                          borderRadius: BorderRadius.circular(8),
                          onTap: _submitting
                              ? null
                              : () {
                                  setState(() {
                                    _showServerField = !_showServerField;
                                  });
                                },
                          child: Padding(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 4,
                              vertical: 8,
                            ),
                            child: Row(
                              children: [
                                Icon(
                                  Icons.dns_outlined,
                                  size: 16,
                                  color: p.muted,
                                ),
                                const SizedBox(width: 6),
                                Expanded(
                                  child: Text(
                                    '服务地址：${displayServerUrl.isEmpty ? AppConfig.defaultServerUrl : displayServerUrl}',
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(
                                      color: p.muted,
                                      fontSize: 13,
                                    ),
                                  ),
                                ),
                                Icon(
                                  _showServerField
                                      ? Icons.expand_less
                                      : Icons.expand_more,
                                  size: 18,
                                  color: p.focus,
                                ),
                              ],
                            ),
                          ),
                        ),
                        if (_showServerField) ...[
                          const SizedBox(height: 8),
                          TextFormField(
                            key: const Key('login_server_url'),
                            controller: _serverUrlController,
                            enabled: !_submitting,
                            keyboardType: TextInputType.url,
                            autocorrect: false,
                            onChanged: (_) => setState(() {}),
                            decoration: const InputDecoration(
                              labelText: '服务地址',
                              hintText: AppConfig.defaultServerUrl,
                              prefixIcon: Icon(Icons.link),
                            ),
                            validator: (value) =>
                                AppConfig.validateServerUrl(value ?? ''),
                          ),
                        ],
                        const SizedBox(height: 18),
                        FilledButton(
                          key: const Key('login_submit'),
                          onPressed: _submitting ? null : _submit,
                          child: _submitting
                              ? SizedBox(
                                  width: 20,
                                  height: 20,
                                  child: CircularProgressIndicator(
                                    strokeWidth: 2.2,
                                    color: p.actionInk,
                                  ),
                                )
                              : const Text('登录'),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
