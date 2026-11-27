import 'package:flutter/services.dart';
import 'package:flutter_math_fork/flutter_math.dart';
import 'package:markdown/markdown.dart' as md;
import 'package:material_ui/material_ui.dart';

import '../common/app_theme.dart';

class MarkdownMathView extends StatelessWidget {
  const MarkdownMathView({
    super.key,
    required this.data,
    this.textStyle,
  });

  final String data;
  final TextStyle? textStyle;

  static final List<md.BlockSyntax> _blockSyntaxes = [
    _MathBlockSyntax(),
    const md.TableSyntax(),
    const md.FencedCodeBlockSyntax(),
    const md.HeaderWithIdSyntax(),
    const md.SetextHeaderWithIdSyntax(),
    const md.BlockquoteSyntax(),
    const md.HorizontalRuleSyntax(),
    const md.UnorderedListSyntax(),
    const md.OrderedListSyntax(),
  ];

  static final List<md.InlineSyntax> _inlineSyntaxes = [
    _MathInlineSyntax(),
    md.StrikethroughSyntax(),
    md.AutolinkExtensionSyntax(),
  ];

  @override
  Widget build(BuildContext context) {
    if (data.isEmpty) return const SizedBox.shrink();
    final p = AppTheme.paletteOf(context);
    final baseStyle =
        textStyle ?? TextStyle(color: p.ink, fontSize: 15.5, height: 1.58);

    List<md.Node> nodes;
    try {
      final document = md.Document(
        extensionSet: md.ExtensionSet.gitHubFlavored,
        blockSyntaxes: _blockSyntaxes,
        inlineSyntaxes: _inlineSyntaxes,
        encodeHtml: false,
      );
      nodes = document.parse(data);
    } catch (_) {
      return SelectableText(data, style: baseStyle);
    }

    if (nodes.isEmpty) {
      return SelectableText(data, style: baseStyle);
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      mainAxisSize: MainAxisSize.min,
      children: _buildBlockNodes(context, nodes, baseStyle),
    );
  }

  List<Widget> _buildBlockNodes(
    BuildContext context,
    List<md.Node> nodes,
    TextStyle baseStyle,
  ) {
    final widgets = <Widget>[];
    for (var i = 0; i < nodes.length; i++) {
      final built = _buildBlockNode(context, nodes[i], baseStyle);
      if (built != null) {
        if (widgets.isNotEmpty) {
          widgets.add(const SizedBox(height: 8));
        }
        widgets.add(built);
      }
    }
    return widgets;
  }

  Widget? _buildBlockNode(
    BuildContext context,
    md.Node node,
    TextStyle baseStyle,
  ) {
    final p = AppTheme.paletteOf(context);
    if (node is md.Text) {
      final text = node.text.trim();
      if (text.isEmpty) return null;
      return SelectableText(text, style: baseStyle);
    }
    if (node is! md.Element) return null;

    switch (node.tag) {
      case 'math-block':
        return _MathBlockWidget(
          expression: node.textContent.trim(),
          baseStyle: baseStyle,
        );
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6':
        final level = int.tryParse(node.tag.substring(1)) ?? 3;
        final size = switch (level) {
          1 => 20.0,
          2 => 18.0,
          3 => 16.5,
          _ => 15.5,
        };
        return Padding(
          padding: EdgeInsets.only(top: level <= 2 ? 6 : 2),
          child: _buildRichText(
            context,
            node.children ?? const [],
            baseStyle.copyWith(
              fontSize: size,
              fontWeight: FontWeight.w700,
              height: 1.35,
            ),
          ),
        );
      case 'p':
        return _buildRichText(context, node.children ?? const [], baseStyle);
      case 'pre':
        return _buildCodeBlock(context, node, baseStyle);
      case 'blockquote':
        return Container(
          padding: const EdgeInsets.fromLTRB(12, 6, 8, 6),
          decoration: BoxDecoration(
            color: p.surface,
            border: Border(left: BorderSide(color: p.accent, width: 3)),
            borderRadius: const BorderRadius.only(
              topRight: Radius.circular(6),
              bottomRight: Radius.circular(6),
            ),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            mainAxisSize: MainAxisSize.min,
            children: _buildBlockNodes(
              context,
              node.children ?? const [],
              baseStyle.copyWith(color: p.muted),
            ),
          ),
        );
      case 'ul':
      case 'ol':
        return _buildList(
          context,
          node.children ?? const [],
          ordered: node.tag == 'ol',
          baseStyle: baseStyle,
        );
      case 'hr':
        return Divider(color: p.line, height: 16);
      case 'table':
        return _buildTable(context, node, baseStyle);
      default:
        if (node.children != null && node.children!.isNotEmpty) {
          return _buildRichText(context, node.children!, baseStyle);
        }
        return SelectableText(node.textContent, style: baseStyle);
    }
  }

  Widget _buildList(
    BuildContext context,
    List<md.Node> items, {
    required bool ordered,
    required TextStyle baseStyle,
  }) {
    final p = AppTheme.paletteOf(context);
    final rows = <Widget>[];
    var index = 1;
    for (final child in items) {
      if (child is! md.Element || child.tag != 'li') continue;
      final marker = ordered ? '${index++}.' : '•';
      final liChildren = child.children ?? const [];
      final hasBlockChild = liChildren.any(
        (c) =>
            c is md.Element &&
            const {'p', 'ul', 'ol', 'pre', 'blockquote', 'math-block', 'table'}
                .contains(c.tag),
      );
      final content = hasBlockChild
          ? Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              mainAxisSize: MainAxisSize.min,
              children: _buildBlockNodes(context, liChildren, baseStyle),
            )
          : _buildRichText(context, liChildren, baseStyle);

      rows.add(
        Padding(
          padding: const EdgeInsets.only(bottom: 4),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              SizedBox(
                width: ordered ? 24 : 16,
                child: Text(
                  marker,
                  style: baseStyle.copyWith(
                    color: p.muted,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
              Expanded(child: content),
            ],
          ),
        ),
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      mainAxisSize: MainAxisSize.min,
      children: rows,
    );
  }

  Widget _buildCodeBlock(
    BuildContext context,
    md.Element preNode,
    TextStyle baseStyle,
  ) {
    final p = AppTheme.paletteOf(context);
    String language = '';
    String codeText = preNode.textContent;
    final children = preNode.children;
    if (children != null && children.isNotEmpty) {
      final first = children.first;
      if (first is md.Element && first.tag == 'code') {
        codeText = first.textContent;
        final cls = first.attributes['class'] ?? '';
        final match = RegExp(r'language-([a-zA-Z0-9_+#.-]+)').firstMatch(cls);
        if (match != null) {
          language = match.group(1) ?? '';
        }
      }
    }
    if (codeText.endsWith('\n')) {
      codeText = codeText.substring(0, codeText.length - 1);
    }

    return Container(
      decoration: BoxDecoration(
        color: p.surface,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: p.line),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: [
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
            decoration: BoxDecoration(
              color: p.sidebar,
              border: Border(bottom: BorderSide(color: p.line)),
            ),
            child: Row(
              children: [
                Text(
                  language.isEmpty ? '代码' : language,
                  style: TextStyle(
                    color: p.muted,
                    fontSize: 12,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                const Spacer(),
                InkWell(
                  borderRadius: BorderRadius.circular(6),
                  onTap: () {
                    Clipboard.setData(ClipboardData(text: codeText));
                    ScaffoldMessenger.of(context).showSnackBar(
                      const SnackBar(
                        content: Text('已复制代码'),
                        duration: Duration(seconds: 1),
                      ),
                    );
                  },
                  child: Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 6,
                      vertical: 2,
                    ),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(Icons.copy_outlined, size: 14, color: p.focus),
                        const SizedBox(width: 4),
                        Text(
                          '复制代码',
                          style: TextStyle(
                            color: p.focus,
                            fontSize: 12,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ],
            ),
          ),
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            padding: const EdgeInsets.all(12),
            child: SelectableText(
              codeText,
              style: TextStyle(
                fontFamily: 'monospace',
                fontSize: 13.5,
                height: 1.5,
                color: p.ink,
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildTable(
    BuildContext context,
    md.Element tableNode,
    TextStyle baseStyle,
  ) {
    final p = AppTheme.paletteOf(context);
    final headerRows = <List<md.Element>>[];
    final bodyRows = <List<md.Element>>[];

    for (final section in tableNode.children ?? const <md.Node>[]) {
      if (section is! md.Element) continue;
      for (final tr in section.children ?? const <md.Node>[]) {
        if (tr is! md.Element || tr.tag != 'tr') continue;
        final cells = (tr.children ?? const <md.Node>[])
            .whereType<md.Element>()
            .where((c) => c.tag == 'th' || c.tag == 'td')
            .toList(growable: false);
        if (cells.isEmpty) continue;
        if (section.tag == 'thead') {
          headerRows.add(cells);
        } else {
          bodyRows.add(cells);
        }
      }
    }

    final allRows = [...headerRows, ...bodyRows];
    if (allRows.isEmpty) return const SizedBox.shrink();
    final colCount = allRows.fold<int>(
      0,
      (maxCols, row) => row.length > maxCols ? row.length : maxCols,
    );

    List<TableRow> buildRows(List<List<md.Element>> rows, bool isHeader) {
      return rows.map((cells) {
        final padded = List<Widget>.generate(colCount, (idx) {
          if (idx >= cells.length) return const SizedBox.shrink();
          return Padding(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
            child: _buildRichText(
              context,
              cells[idx].children ?? const [],
              baseStyle.copyWith(
                fontSize: 13.5,
                fontWeight: isHeader ? FontWeight.w600 : FontWeight.w400,
              ),
            ),
          );
        });
        return TableRow(
          decoration: isHeader ? BoxDecoration(color: p.surface) : null,
          children: padded,
        );
      }).toList(growable: false);
    }

    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      child: Container(
        decoration: BoxDecoration(
          border: Border.all(color: p.line),
          borderRadius: BorderRadius.circular(8),
        ),
        clipBehavior: Clip.antiAlias,
        child: Table(
          defaultColumnWidth: const IntrinsicColumnWidth(),
          border: TableBorder.symmetric(
            inside: BorderSide(color: p.line),
          ),
          children: [
            ...buildRows(headerRows, true),
            ...buildRows(bodyRows, false),
          ],
        ),
      ),
    );
  }

  Widget _buildRichText(
    BuildContext context,
    List<md.Node> nodes,
    TextStyle style,
  ) {
    final spans = _buildInlineSpans(context, nodes, style);
    if (spans.isEmpty) return const SizedBox.shrink();
    return Text.rich(
      TextSpan(style: style, children: spans),
    );
  }

  List<InlineSpan> _buildInlineSpans(
    BuildContext context,
    List<md.Node> nodes,
    TextStyle style,
  ) {
    final p = AppTheme.paletteOf(context);
    final spans = <InlineSpan>[];

    for (final node in nodes) {
      if (node is md.Text) {
        spans.add(TextSpan(text: node.text, style: style));
        continue;
      }
      if (node is! md.Element) continue;

      switch (node.tag) {
        case 'strong':
          spans.addAll(
            _buildInlineSpans(
              context,
              node.children ?? const [],
              style.copyWith(fontWeight: FontWeight.w700),
            ),
          );
        case 'em':
          spans.addAll(
            _buildInlineSpans(
              context,
              node.children ?? const [],
              style.copyWith(fontStyle: FontStyle.italic),
            ),
          );
        case 'del':
          spans.addAll(
            _buildInlineSpans(
              context,
              node.children ?? const [],
              style.copyWith(decoration: TextDecoration.lineThrough),
            ),
          );
        case 'code':
          spans.add(
            WidgetSpan(
              alignment: PlaceholderAlignment.baseline,
              baseline: TextBaseline.alphabetic,
              child: Container(
                padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                decoration: BoxDecoration(
                  color: p.surface,
                  borderRadius: BorderRadius.circular(5),
                  border: Border.all(color: p.line),
                ),
                child: Text(
                  node.textContent,
                  style: TextStyle(
                    fontFamily: 'monospace',
                    fontSize: (style.fontSize ?? 15) * 0.88,
                    color: p.focus,
                  ),
                ),
              ),
            ),
          );
        case 'a':
          spans.addAll(
            _buildInlineSpans(
              context,
              node.children ?? const [],
              style.copyWith(
                color: p.action,
                decoration: TextDecoration.underline,
                decorationColor: p.action,
              ),
            ),
          );
        case 'br':
          spans.add(const TextSpan(text: '\n'));
        case 'math-inline':
          final expr = node.textContent.trim();
          final isDisplay = node.attributes['display'] == 'true';
          spans.add(
            WidgetSpan(
              alignment: PlaceholderAlignment.middle,
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 2),
                child: _SafeMathTex(
                  expression: expr,
                  mathStyle: isDisplay ? MathStyle.display : MathStyle.text,
                  textStyle: style,
                ),
              ),
            ),
          );
        default:
          spans.addAll(
            _buildInlineSpans(context, node.children ?? const [], style),
          );
      }
    }

    return spans;
  }
}

class _MathBlockWidget extends StatelessWidget {
  const _MathBlockWidget({
    required this.expression,
    required this.baseStyle,
  });

  final String expression;
  final TextStyle baseStyle;

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      decoration: BoxDecoration(
        color: p.surface,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: p.line),
      ),
      child: SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        child: _SafeMathTex(
          expression: expression,
          mathStyle: MathStyle.display,
          textStyle: baseStyle.copyWith(fontSize: 16),
        ),
      ),
    );
  }
}

class _SafeMathTex extends StatelessWidget {
  const _SafeMathTex({
    required this.expression,
    required this.mathStyle,
    required this.textStyle,
  });

  final String expression;
  final MathStyle mathStyle;
  final TextStyle textStyle;

  @override
  Widget build(BuildContext context) {
    final p = AppTheme.paletteOf(context);
    if (expression.isEmpty) return const SizedBox.shrink();
    return Math.tex(
      expression,
      mathStyle: mathStyle,
      textStyle: textStyle,
      onErrorFallback: (_) {
        return Text(
          expression,
          style: TextStyle(
            fontFamily: 'monospace',
            fontSize: (textStyle.fontSize ?? 15) * 0.9,
            color: p.muted,
          ),
        );
      },
    );
  }
}

/// Parses block-level `$$...$$` and `\[...\]` formulas (single-line or multi-line).
class _MathBlockSyntax extends md.BlockSyntax {
  @override
  RegExp get pattern => RegExp(r'^[ \t]*(?:\$\$|\\\[)');

  @override
  bool canParse(md.BlockParser parser) =>
      pattern.hasMatch(parser.current.content);

  @override
  md.Node? parse(md.BlockParser parser) {
    final firstLine = parser.current.content.trimLeft();
    final isDollar = firstLine.startsWith(r'$$');
    final open = isDollar ? r'$$' : r'\[';
    final close = isDollar ? r'$$' : r'\]';

    final afterOpen = firstLine.substring(open.length);
    final sameLineClose = afterOpen.indexOf(close);
    if (sameLineClose >= 0) {
      final expr = afterOpen.substring(0, sameLineClose).trim();
      final trailing = afterOpen.substring(sameLineClose + close.length).trim();
      if (trailing.isEmpty && expr.isNotEmpty) {
        parser.advance();
        return md.Element.text('math-block', expr);
      }
      return null;
    }

    final buffer = StringBuffer();
    if (afterOpen.trim().isNotEmpty) {
      buffer.writeln(afterOpen);
    }
    parser.advance();

    while (!parser.isDone) {
      final line = parser.current.content;
      final closeIndex = line.indexOf(close);
      if (closeIndex >= 0) {
        final beforeClose = line.substring(0, closeIndex);
        if (beforeClose.trim().isNotEmpty) {
          buffer.writeln(beforeClose);
        }
        parser.advance();
        return md.Element.text('math-block', buffer.toString().trim());
      }
      buffer.writeln(line);
      parser.advance();
    }

    // Unclosed block formula (e.g. mid-stream): render as fallback block.
    final raw = buffer.toString().trim();
    if (raw.isEmpty) return null;
    return md.Element.text('math-block', raw);
  }
}

/// Parses inline `\(...\)`, `\[...\]`, `$$...$$`, and price-safe `$...$`.
class _MathInlineSyntax extends md.InlineSyntax {
  _MathInlineSyntax()
      : super(
          r'\\\(([\s\S]+?)\\\)|\\\[([\s\S]+?)\\\]|\$\$([^$\n]+?)\$\$|\$(?!\$)(?!\s)((?:\\.|[^$\\\n`])+?)(?<!\s)\$(?!\d)',
        );

  @override
  bool onMatch(md.InlineParser parser, Match match) {
    final paren = match.group(1);
    final bracket = match.group(2);
    final doubleDollar = match.group(3);
    final singleDollar = match.group(4);

    final raw = paren ?? bracket ?? doubleDollar ?? singleDollar;
    if (raw == null || raw.trim().isEmpty) return false;

    final element = md.Element.text('math-inline', raw.trim());
    if (bracket != null || doubleDollar != null) {
      element.attributes['display'] = 'true';
    }
    parser.addNode(element);
    return true;
  }
}
