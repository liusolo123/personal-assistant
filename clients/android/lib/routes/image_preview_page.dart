import 'dart:io';

import 'package:material_ui/material_ui.dart';

class ImagePreviewArgs {
  const ImagePreviewArgs({
    required this.title,
    this.imageUrl,
    this.headers,
    this.localPath,
  });

  final String title;
  final String? imageUrl;
  final Map<String, String>? headers;
  final String? localPath;
}

class ImagePreviewPage extends StatelessWidget {
  const ImagePreviewPage({
    super.key,
    required this.args,
  });

  final ImagePreviewArgs args;

  @override
  Widget build(BuildContext context) {
    Widget imageWidget;
    if (args.localPath != null && args.localPath!.isNotEmpty) {
      imageWidget = Image.file(
        File(args.localPath!),
        fit: BoxFit.contain,
        errorBuilder: (_, _, _) => const _ImageError(),
      );
    } else if (args.imageUrl != null && args.imageUrl!.isNotEmpty) {
      imageWidget = Image.network(
        args.imageUrl!,
        headers: args.headers,
        fit: BoxFit.contain,
        loadingBuilder: (context, child, progress) {
          if (progress == null) return child;
          return const Center(
            child: CircularProgressIndicator(color: Colors.white),
          );
        },
        errorBuilder: (_, _, _) => const _ImageError(),
      );
    } else {
      imageWidget = const _ImageError();
    }

    return Scaffold(
      backgroundColor: Colors.black,
      appBar: AppBar(
        backgroundColor: Colors.black,
        foregroundColor: Colors.white,
        shape: const Border(),
        title: Text(
          args.title,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: const TextStyle(color: Colors.white, fontSize: 16),
        ),
      ),
      body: Center(
        child: InteractiveViewer(
          minScale: 0.5,
          maxScale: 5.0,
          child: imageWidget,
        ),
      ),
    );
  }
}

class _ImageError extends StatelessWidget {
  const _ImageError();

  @override
  Widget build(BuildContext context) {
    return const Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        Icon(Icons.broken_image_outlined, color: Colors.white70, size: 42),
        SizedBox(height: 10),
        Text(
          '图片加载失败或原件已删除',
          style: TextStyle(color: Colors.white70, fontSize: 14),
        ),
      ],
    );
  }
}
