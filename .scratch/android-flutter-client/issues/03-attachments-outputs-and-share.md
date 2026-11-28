# 03 附件收发、产出文件打开与系统 Share Intent

Status: done
Blocked by: 02

## Scope

补齐移动端图片与文档附件收发、助理产出文件下载打开以及 Android 系统分享菜单（Share Intent）接入。

## Deliverables

- 附件上传与预览：
  - 底部输入区支持相册选图、拍照、系统文件选择器（遵循服务端格式与大小限制：图 5 MiB、文档 20 MiB、单条 50 MB）；
  - 通过 `PUT /api/client/v1/.../attachments/:id` 流式上传并在发送消息时附带 `attachmentDigest`，支持删除附件原件；
  - 新增 `ImagePreviewPage` 支持聊天图片全屏双指缩放预览。
- 产出文件与文档打开：
  - 渲染助理回复中的「产出文件」卡片（Markdown / HTML / PDF 等），支持下载到本地并调用 Android 系统默认应用打开或分享保存（不在 App 内自研文档阅读器），支持删除产出文件原件。
- Android 系统分享（Share Intent）：
  - 在 `AndroidManifest.xml` 与 `MainActivity.kt` 注册 `ACTION_SEND` / `ACTION_SEND_MULTIPLE`（文字、链接、图片、文档）；
  - 通过 `native_bridge.dart` 传入 `ChatState`，默认载入主会话输入框草稿/待发附件，输入框上方提供一键切换目标旁聊，不自动发送，由用户确认后发送。

## Acceptance Criteria

1. 小米 13 聊天内可拍照、选图、选 PDF/Office 文档发送，并可全屏缩放预览图片。
2. 助理生成的 PDF/HTML/Markdown 产出文件下载后可正常调起系统应用打开。
3. 从微信、浏览器或系统相册点击「分享 -> 个人助理」，能正确载入主会话草稿或待发附件，并支持切换目标会话后手动发送。
