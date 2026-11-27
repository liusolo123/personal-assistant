import 'package:assistant/common/app_theme.dart';
import 'package:assistant/widgets/markdown_math_view.dart';
import 'package:flutter_math_fork/flutter_math.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

void main() {
  Widget wrap(Widget child) {
    return MaterialApp(
      theme: AppTheme.light(),
      home: Scaffold(
        body: SingleChildScrollView(
          padding: const EdgeInsets.all(16),
          child: child,
        ),
      ),
    );
  }

  testWidgets('renders markdown, code block copy button, and LaTeX math',
      (tester) async {
    const sample = r'''
## 结论

价格是 $100 和 $50，而质能方程为 $E = mc^2$。

$$
\frac{a + b}{2}
$$

```dart
void main() => print('ok');
```
''';

    await tester.pumpWidget(wrap(const MarkdownMathView(data: sample)));
    await tester.pumpAndSettle();

    expect(find.text('dart'), findsOneWidget);
    expect(find.text('复制代码'), findsOneWidget);
    // Inline + block math render via Math widget, while $100/$50 stay plain text.
    expect(find.byType(Math), findsNWidgets(2));
    expect(find.textContaining(r'$100'), findsOneWidget);
  });

  testWidgets('gracefully falls back on incomplete streaming LaTeX',
      (tester) async {
    const incomplete = r'''
正在推导：

$$
\frac{1}{
''';

    await tester.pumpWidget(wrap(const MarkdownMathView(data: incomplete)));
    await tester.pumpAndSettle();

    expect(tester.takeException(), isNull);
    expect(find.textContaining(r'\frac{1}{'), findsOneWidget);
  });
}
