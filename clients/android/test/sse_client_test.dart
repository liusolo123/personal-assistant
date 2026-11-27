import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:assistant/common/sse_client.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('SseParser', () {
    test('parses split frames, CRLF, multi-line data, id, and heartbeats', () {
      final events = <SseEvent>[];
      var heartbeats = 0;
      final parser = SseParser(
        onEvent: events.add,
        onHeartbeat: () => heartbeats++,
      );

      parser.addText(': heartbeat\r\n');
      parser.addText('id: 42\r\nevent: notif');
      parser.addText('ication\ndata: {"a":1}\ndata: line2\n\n');

      expect(heartbeats, 1);
      expect(events, hasLength(1));
      expect(events.first.id, '42');
      expect(events.first.event, 'notification');
      expect(events.first.data, '{"a":1}\nline2');
      expect(parser.lastEventId, '42');
    });
  });

  group('SseClient', () {
    test('handles split UTF-8 chunks and reconnects with Last-Event-ID',
        () async {
      final receivedHeaders = <HttpHeaders>[];
      var attempt = 0;
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));

      server.listen((request) async {
        attempt++;
        receivedHeaders.add(request.headers);
        request.response.statusCode = HttpStatus.ok;
        request.response.headers.set(
          HttpHeaders.contentTypeHeader,
          'text/event-stream; charset=utf-8',
        );

        if (attempt == 1) {
          // Split a 3-byte UTF-8 Chinese character ("你") across two TCP writes.
          final frameBytes = utf8.encode('id: 10\nevent: delta\ndata: 你好\n\n');
          final splitAt = utf8.encode('id: 10\nevent: delta\ndata: ').length + 1;
          request.response.add(frameBytes.sublist(0, splitAt));
          await request.response.flush();
          request.response.add(frameBytes.sublist(splitAt));
          await request.response.flush();
          await request.response.close();
        } else {
          request.response.write('id: 11\nevent: delta\ndata: 重连成功\n\n');
          await request.response.flush();
          await Future<void>.delayed(const Duration(milliseconds: 200));
          await request.response.close();
        }
      });

      final events = <SseEvent>[];
      final secondArrived = Completer<void>();
      final client = SseClient(
        uriProvider: () =>
            Uri.parse('http://127.0.0.1:${server.port}/api/client/v1/events'),
        headersProvider: () => const {'Authorization': 'Bearer test-token'},
        initialBackoff: const Duration(milliseconds: 40),
        maxBackoff: const Duration(milliseconds: 200),
        onEvent: (event) {
          events.add(event);
          if (events.length == 2 && !secondArrived.isCompleted) {
            secondArrived.complete();
          }
        },
      );
      addTearDown(client.close);

      client.start();
      await secondArrived.future.timeout(const Duration(seconds: 5));
      await client.close();

      expect(events.map((e) => e.data).toList(), ['你好', '重连成功']);
      expect(receivedHeaders[0].value('authorization'), 'Bearer test-token');
      expect(receivedHeaders[1].value('last-event-id'), '10');
    });

    test('triggers onUnauthorized and stops reconnecting on 401', () async {
      var requests = 0;
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));

      server.listen((request) async {
        requests++;
        request.response.statusCode = HttpStatus.unauthorized;
        await request.response.close();
      });

      final unauthorized = Completer<void>();
      final client = SseClient(
        uriProvider: () =>
            Uri.parse('http://127.0.0.1:${server.port}/api/client/v1/events'),
        headersProvider: () => const {'Authorization': 'Bearer bad-token'},
        initialBackoff: const Duration(milliseconds: 30),
        onEvent: (_) {},
        onUnauthorized: () async {
          if (!unauthorized.isCompleted) unauthorized.complete();
        },
      );
      addTearDown(client.close);

      client.start();
      await unauthorized.future.timeout(const Duration(seconds: 5));
      await Future<void>.delayed(const Duration(milliseconds: 120));

      expect(requests, 1);
      expect(client.state, SseConnectionState.disconnected);
    });
  });
}
