import 'dart:async';

import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../common/api_client.dart';
import '../common/app_theme.dart';
import '../models/persona_models.dart';
import '../states/directory_state.dart';
import '../widgets/app_banner.dart';
import '../widgets/discard_changes_dialog.dart';
import '../widgets/floating_glass_surface.dart';

/// Full-screen editor for the account's single assistant persona.
class PersonaPage extends StatefulWidget {
  const PersonaPage({super.key});

  @override
  State<PersonaPage> createState() => _PersonaPageState();
}

class _PersonaPageState extends State<PersonaPage> {
  final TextEditingController _userAddress = TextEditingController();
  final TextEditingController _assistantName = TextEditingController();
  final TextEditingController _styleNotes = TextEditingController();
  final TextEditingController _basePersona = TextEditingController();
  final Set<String> _selectedPresets = <String>{};

  DirectoryState? _directory;
  PersonaSnapshot? _baseline;
  int? _baselineVersion;
  bool _synced = false;
  bool _applyingFields = false;
  bool _saving = false;
  bool _loading = false;
  bool _remoteUpdated = false;
  String? _error;
  Map<String, String> _fieldErrors = const {};

  @override
  void initState() {
    super.initState();
    for (final controller in _controllers) {
      controller.addListener(_onFormChanged);
    }
  }

  List<TextEditingController> get _controllers => [
        _userAddress,
        _assistantName,
        _styleNotes,
        _basePersona,
      ];

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final directory = context.read<DirectoryState>();
    if (!identical(directory, _directory)) {
      _directory?.removeListener(_onPersonaChanged);
      _directory = directory;
      directory.addListener(_onPersonaChanged);
      _synced = false;
    }
    _syncBaseline();
  }

  @override
  void dispose() {
    _directory?.removeListener(_onPersonaChanged);
    for (final controller in _controllers) {
      controller.removeListener(_onFormChanged);
      controller.dispose();
    }
    super.dispose();
  }

  void _onFormChanged() {
    if (_applyingFields) return;
    if (mounted) setState(() {});
  }

  void _onPersonaChanged() {
    if (!mounted || _saving) return;
    final persona = _directory?.persona;
    if (persona == null || persona.version == _baselineVersion) return;
    setState(() {
      _syncBaseline();
    });
  }

  bool get _dirty {
    final baseline = _baseline;
    if (baseline == null) {
      return false;
    }
    final fields = baseline.fields;
    return _userAddress.text.trim() != fields.userAddress ||
        _assistantName.text.trim() != fields.assistantName ||
        _styleNotes.text.trim() != fields.styleNotes ||
        _basePersona.text.trim() != fields.basePersona ||
        _selectedPresets.length != fields.stylePresets.length ||
        !_selectedPresets.every(fields.stylePresets.contains);
  }

  bool get _formIsEmpty =>
      _userAddress.text.trim().isEmpty &&
      _assistantName.text.trim().isEmpty &&
      _styleNotes.text.trim().isEmpty &&
      _basePersona.text.trim().isEmpty &&
      _selectedPresets.isEmpty;

  void _syncBaseline() {
    final persona = _directory?.persona;
    if (persona == null) return;
    // Compare against the previous baseline before adopting the new snapshot, so
    // unsaved local edits survive a persona event from another device.
    final wasDirty = _synced && _dirty;
    _baselineVersion = persona.version;
    _baseline = persona;
    _synced = true;
    if (!wasDirty) {
      _applyFields(persona.fields);
      _remoteUpdated = false;
    } else {
      _remoteUpdated = true;
    }
  }

  void _applyFields(PersonaFields fields) {
    _applyingFields = true;
    _userAddress.text = fields.userAddress;
    _assistantName.text = fields.assistantName;
    _styleNotes.text = fields.styleNotes;
    _basePersona.text = fields.basePersona;
    _selectedPresets
      ..clear()
      ..addAll(fields.stylePresets);
    _applyingFields = false;
  }

  PersonaLimits get _limits => _baseline?.limits ?? const PersonaLimits();

  List<StylePresetOption> get _presets {
    final presets = _baseline?.presets ?? const <StylePresetOption>[];
    return presets.isEmpty ? defaultStylePresets : presets;
  }

  void _togglePreset(String id) {
    setState(() {
      if (_selectedPresets.contains(id)) {
        _selectedPresets.remove(id);
      } else if (_selectedPresets.length < _limits.stylePresets) {
        _selectedPresets.add(id);
      }
    });
  }

  Future<void> _reload() async {
    final directory = _directory;
    if (directory == null || _loading) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    await directory.refreshPersona();
    if (!mounted) return;
    setState(() {
      _loading = false;
      _syncBaseline();
      if (directory.persona == null) {
        _error = '角色设定暂时不可用，请稍后再试。';
      }
    });
  }

  Map<String, String> _validate(PersonaFields fields) {
    final limits = _limits;
    final errors = <String, String>{};
    if (personaTextLength(fields.userAddress) > limits.userAddress) {
      errors['userAddress'] = '最多 ${limits.userAddress} 个字。';
    }
    if (personaTextLength(fields.assistantName) > limits.assistantName) {
      errors['assistantName'] = '最多 ${limits.assistantName} 个字。';
    }
    if (personaTextLength(fields.styleNotes) > limits.styleNotes) {
      errors['styleNotes'] = '最多 ${limits.styleNotes} 个字。';
    }
    if (personaTextLength(fields.basePersona) > limits.basePersona) {
      errors['basePersona'] = '最多 ${limits.basePersona} 个字。';
    }
    if (fields.stylePresets.length > limits.stylePresets) {
      errors['stylePresets'] = '最多选择 ${limits.stylePresets} 个风格标签。';
    }
    return errors;
  }

  Future<void> _save() async {
    if (_saving) return;
    final directory = _directory;
    if (directory == null) return;
    final fields = PersonaFields(
      userAddress: _userAddress.text.trim(),
      assistantName: _assistantName.text.trim(),
      stylePresets: _selectedPresets.toList(growable: false),
      styleNotes: _styleNotes.text.trim(),
      basePersona: _basePersona.text.trim(),
    );
    final errors = _validate(fields);
    if (errors.isNotEmpty) {
      setState(() {
        _fieldErrors = errors;
        _error = '请先修正标出的字段。';
      });
      return;
    }

    setState(() {
      _saving = true;
      _error = null;
      _fieldErrors = const {};
    });
    try {
      final updated = await directory.savePersona(fields);
      if (!mounted) return;
      setState(() {
        _baseline = updated;
        _baselineVersion = updated.version;
        _synced = true;
        _applyFields(updated.fields);
        _remoteUpdated = false;
      });
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('角色设定已保存')),
      );
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.message;
        _fieldErrors = e.fieldErrors ?? const {};
      });
      if (e.statusCode == 409) {
        unawaited(directory.refreshPersona());
      }
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _error = '保存失败，请稍后重试。';
      });
    } finally {
      if (mounted) {
        setState(() {
          _saving = false;
        });
      }
    }
  }

  void _restoreDefaults() {
    setState(() {
      _userAddress.clear();
      _assistantName.clear();
      _styleNotes.clear();
      _basePersona.clear();
      _selectedPresets.clear();
      _fieldErrors = const {};
      _error = null;
    });
    ScaffoldMessenger.of(context).showSnackBar(
      const SnackBar(content: Text('已清空全部字段，点击「保存」后生效。')),
    );
  }

  Future<void> _requestClose() async {
    if (_dirty) {
      final discard = await confirmDiscardChanges(
        context,
        message: '你对角色设定的改动还没有保存，返回后将丢失。',
      );
      if (!discard || !mounted) return;
    }
    if (!mounted) return;
    if (context.canPop()) {
      context.pop();
    } else {
      context.go('/chat/main');
    }
  }

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    final directory = context.watch<DirectoryState>();
    final persona = directory.persona;
    final safeTop = MediaQuery.paddingOf(context).top;
    final bgColor = Theme.of(context).scaffoldBackgroundColor;

    final scaffold = Scaffold(
      body: Stack(
        children: [
          ListView(
            padding: EdgeInsets.fromLTRB(16, safeTop + 72, 16, 40),
            children: [
              if (_error != null) ...[
                AppBanner(
                  message: _error!,
                  isError: true,
                  trailing: TextButton(
                    onPressed: _reload,
                    child: const Text('重试'),
                  ),
                ),
                const SizedBox(height: 12),
              ],
              if (_remoteUpdated) ...[
                const AppBanner(
                  message: '角色设定已在其他设备更新。当前编辑内容未改动，保存时将按最新版本提交。',
                ),
                const SizedBox(height: 12),
              ],
              Card(
                child: Padding(
                  padding: const EdgeInsets.all(18),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        '角色设定',
                        style: TextStyle(
                          color: p.ink,
                          fontSize: 16,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                      const SizedBox(height: 6),
                      Text(
                        persona == null
                            ? '正在加载角色设定…'
                            : persona.initialized
                                ? '已初始化：之后只能在界面的角色设定面板中手动修改。'
                                : '尚未初始化：也可以直接回复主会话中的引导消息。在此保存后会永久关闭对话内设定入口。',
                        style: TextStyle(
                          color: p.muted,
                          fontSize: 12.5,
                          height: 1.45,
                        ),
                      ),
                      const SizedBox(height: 6),
                      Text(
                        '角色设定只影响称呼、语气与表达视角；事实严谨性、工具纪律与安全红线始终优先，且不会写入长期记忆。',
                        style: TextStyle(
                          color: p.muted,
                          fontSize: 12.5,
                          height: 1.45,
                        ),
                      ),
                      if (persona == null) ...[
                        const SizedBox(height: 12),
                        OutlinedButton.icon(
                          key: const Key('persona_reload_button'),
                          onPressed: _loading ? null : _reload,
                          icon: _loading
                              ? const SizedBox(
                                  width: 16,
                                  height: 16,
                                  child: CircularProgressIndicator(strokeWidth: 2),
                                )
                              : const Icon(Icons.refresh, size: 18),
                          label: const Text('重新加载'),
                        ),
                      ],
                    ],
                  ),
                ),
              ),
              const SizedBox(height: 14),
              _buildTextFieldCard(
                context,
                p,
                key: const Key('persona_user_address_field'),
                label: '你希望我怎么称呼你',
                hint: '例如：阿岚、老板、直接叫名字',
                controller: _userAddress,
                limit: _limits.userAddress,
                fieldKey: 'userAddress',
                counterKey: const Key('persona_user_address_count'),
              ),
              const SizedBox(height: 14),
              _buildTextFieldCard(
                context,
                p,
                key: const Key('persona_assistant_name_field'),
                label: '你想怎么称呼我',
                hint: '留空默认叫 Clio',
                controller: _assistantName,
                limit: _limits.assistantName,
                fieldKey: 'assistantName',
                counterKey: const Key('persona_assistant_name_count'),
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
                              '回复风格与语气',
                              style: TextStyle(
                                color: p.ink,
                                fontSize: 15,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                          ),
                          Text(
                            '${_selectedPresets.length}/${_limits.stylePresets}',
                            key: const Key('persona_presets_count'),
                            style: TextStyle(color: p.muted, fontSize: 12),
                          ),
                        ],
                      ),
                      const SizedBox(height: 4),
                      Text(
                        '最多选择 ${_limits.stylePresets} 个预设，可再补充说明。',
                        style: TextStyle(color: p.muted, fontSize: 12.5),
                      ),
                      const SizedBox(height: 10),
                      Wrap(
                        spacing: 8,
                        runSpacing: 8,
                        children: [
                          for (final preset in _presets)
                            FilterChip(
                              key: Key('persona_preset_${preset.id}'),
                              label: Text(preset.label),
                              selected: _selectedPresets.contains(preset.id),
                              onSelected: !_selectedPresets.contains(preset.id) &&
                                      _selectedPresets.length >=
                                          _limits.stylePresets
                                  ? null
                                  : (_) => _togglePreset(preset.id),
                            ),
                        ],
                      ),
                      if (_fieldErrors['stylePresets'] != null) ...[
                        const SizedBox(height: 8),
                        Text(
                          _fieldErrors['stylePresets']!,
                          style: TextStyle(color: p.warning, fontSize: 12.5),
                        ),
                      ],
                    ],
                  ),
                ),
              ),
              const SizedBox(height: 14),
              _buildTextFieldCard(
                context,
                p,
                key: const Key('persona_style_notes_field'),
                label: '风格补充说明',
                hint: '例如：先给结论，少用列表；不确定时直接说不确定',
                controller: _styleNotes,
                limit: _limits.styleNotes,
                fieldKey: 'styleNotes',
                counterKey: const Key('persona_style_notes_count'),
                maxLines: 4,
              ),
              const SizedBox(height: 14),
              _buildTextFieldCard(
                context,
                p,
                key: const Key('persona_base_persona_field'),
                label: '基础角色设定',
                hint: '身份定位、沟通原则、擅长的视角等',
                controller: _basePersona,
                limit: _limits.basePersona,
                fieldKey: 'basePersona',
                counterKey: const Key('persona_base_persona_count'),
                maxLines: 8,
              ),
              const SizedBox(height: 18),
              Row(
                children: [
                  Expanded(
                    child: OutlinedButton(
                      key: const Key('persona_reset_button'),
                      onPressed: _saving || _formIsEmpty
                          ? null
                          : _restoreDefaults,
                      style: OutlinedButton.styleFrom(
                        minimumSize: const Size.fromHeight(48),
                      ),
                      child: const Text('恢复默认（清空全部字段）'),
                    ),
                  ),
                ],
              ),
              if (_dirty) ...[
                const SizedBox(height: 8),
                Text(
                  '有未保存的更改',
                  key: const Key('persona_dirty_hint'),
                  style: TextStyle(color: p.muted, fontSize: 12.5),
                ),
              ],
              const SizedBox(height: 10),
              FilledButton(
                key: const Key('persona_save_button'),
                onPressed: _saving || persona == null ? null : _save,
                style: FilledButton.styleFrom(
                  minimumSize: const Size.fromHeight(48),
                ),
                child: _saving
                    ? const SizedBox(
                        width: 18,
                        height: 18,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : Text(_dirty ? '保存更改' : '保存'),
              ),
            ],
          ),
          Positioned(
            top: 0,
            left: 0,
            right: 0,
            height: safeTop + 68,
            child: IgnorePointer(
              child: DecoratedBox(
                decoration: BoxDecoration(
                  gradient: LinearGradient(
                    begin: Alignment.topCenter,
                    end: Alignment.bottomCenter,
                    stops: const [0.0, 0.72, 1.0],
                    colors: [
                      bgColor,
                      bgColor.withValues(alpha: 0.92),
                      bgColor.withValues(alpha: 0.0),
                    ],
                  ),
                ),
              ),
            ),
          ),
          Positioned(
            top: safeTop + 10,
            left: 14,
            right: 14,
            height: 48,
            child: Stack(
              alignment: Alignment.center,
              children: [
                IgnorePointer(
                  child: Text(
                    '角色设定',
                    style: TextStyle(
                      color: p.ink,
                      fontSize: 17,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
                Align(
                  alignment: Alignment.centerLeft,
                  child: FloatingGlassSurface(
                    borderRadius: BorderRadius.circular(24),
                    width: 48,
                    height: 48,
                    tooltip: '关闭',
                    buttonKey: const Key('persona_close_button'),
                    onTap: _requestClose,
                    child: Icon(
                      Icons.close_rounded,
                      size: 22,
                      color: p.ink,
                    ),
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );

    return PopScope(
      canPop: !_dirty,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop) unawaited(_requestClose());
      },
      child: scaffold,
    );
  }

  Widget _buildTextFieldCard(
    BuildContext context,
    AppPalette p, {
    required Key key,
    required String label,
    required String hint,
    required TextEditingController controller,
    required int limit,
    required String fieldKey,
    required Key counterKey,
    int maxLines = 1,
  }) {
    final overLimit = personaTextLength(controller.text) > limit;
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(18),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    label,
                    style: TextStyle(
                      color: p.ink,
                      fontSize: 15,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
                Text(
                  '${personaTextLength(controller.text)}/$limit',
                  key: counterKey,
                  style: TextStyle(
                    color: overLimit ? p.warning : p.muted,
                    fontSize: 12,
                  ),
                ),
              ],
            ),
            const SizedBox(height: 8),
            TextField(
              key: key,
              controller: controller,
              minLines: 1,
              maxLines: maxLines,
              decoration: InputDecoration(
                hintText: hint,
                errorText: _fieldErrors[fieldKey],
              ),
            ),
          ],
        ),
      ),
    );
  }
}