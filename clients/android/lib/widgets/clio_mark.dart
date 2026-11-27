import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';

/// Pure-Flutter vector renderer for the Clio 19-C orbital star emblem.
/// Uses an offscreen layer with [BlendMode.clear] so orbital knockouts remain
/// truly transparent over any light, dark, or tinted surface.
class ClioMark extends StatelessWidget {
  const ClioMark({
    super.key,
    required this.size,
    required this.color,
  });

  final double size;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: size,
      height: size,
      child: CustomPaint(
        painter: _ClioMarkPainter(color),
      ),
    );
  }
}

class _ClioMarkPainter extends CustomPainter {
  const _ClioMarkPainter(this.color);

  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final side = math.min(size.width, size.height);
    final bounds = Offset.zero & size;

    canvas.saveLayer(bounds, Paint());
    canvas.translate(size.width / 2, size.height / 2 + side * 0.01);
    final scale = (side / 256.0) * 1.48;
    canvas.scale(scale, scale);

    final fillPaint = Paint()
      ..color = color
      ..style = PaintingStyle.fill
      ..isAntiAlias = true;

    final orbitPaint = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 6.5
      ..strokeCap = StrokeCap.round
      ..isAntiAlias = true;

    final clearStrokePaint = Paint()
      ..blendMode = BlendMode.clear
      ..style = PaintingStyle.stroke
      ..strokeWidth = 15.0
      ..strokeCap = StrokeCap.round
      ..isAntiAlias = true;

    final clearFillPaint = Paint()
      ..blendMode = BlendMode.clear
      ..style = PaintingStyle.fill
      ..isAntiAlias = true;

    const orbitRect = Rect.fromLTRB(-68, -21, 68, 21);
    const tiltRad = -28 * math.pi / 180;

    // 1. Back half of tilted elliptical orbit (upper arc, behind C)
    canvas.save();
    canvas.rotate(tiltRad);
    canvas.drawArc(orbitRect, math.pi, math.pi, false, orbitPaint);
    canvas.restore();

    // 2. Main geometric C ring (48° to 312°)
    final cPath = _ringSectorPath(44, 24, 48, 312);
    canvas.drawPath(cPath, fillPaint);

    // 3. Front half of tilted elliptical orbit (lower arc, with clear knockout)
    canvas.save();
    canvas.rotate(tiltRad);
    canvas.drawArc(orbitRect, 0, math.pi, false, clearStrokePaint);
    canvas.drawArc(orbitRect, 0, math.pi, false, orbitPaint);
    canvas.restore();

    // 4. Clear halo + 4-point Muse spark on upper-right orbit
    canvas.drawCircle(const Offset(52, -28), 14.5, clearFillPaint);
    canvas.drawPath(_sparkPath(52, -28, 13.5, 2.2), fillPaint);

    canvas.restore();
  }

  static Path _ringSectorPath(
    double rOuter,
    double rInner,
    double startDeg,
    double endDeg,
  ) {
    final startRad = startDeg * math.pi / 180;
    final endRad = endDeg * math.pi / 180;
    final sweepRad = (endDeg - startDeg) * math.pi / 180;

    final path = Path()
      ..arcTo(
        Rect.fromCircle(center: Offset.zero, radius: rOuter),
        startRad,
        sweepRad,
        false,
      )
      ..lineTo(rInner * math.cos(endRad), rInner * math.sin(endRad))
      ..arcTo(
        Rect.fromCircle(center: Offset.zero, radius: rInner),
        endRad,
        -sweepRad,
        false,
      )
      ..close();
    return path;
  }

  static Path _sparkPath(double cx, double cy, double rOuter, double rInner) {
    return Path()
      ..moveTo(cx, cy - rOuter)
      ..quadraticBezierTo(cx, cy - rInner, cx + rOuter, cy)
      ..quadraticBezierTo(cx, cy + rInner, cx, cy + rOuter)
      ..quadraticBezierTo(cx, cy + rInner, cx - rOuter, cy)
      ..quadraticBezierTo(cx, cy - rInner, cx, cy - rOuter)
      ..close();
  }

  @override
  bool shouldRepaint(covariant _ClioMarkPainter oldDelegate) =>
      oldDelegate.color != color;
}
