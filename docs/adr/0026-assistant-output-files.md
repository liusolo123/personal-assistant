# 助理产出文件采用独立存储、Typst 渲染与 HTML 沙箱预览

助理在回复中为当前任务生成或从 `/workspace` 发布的 `pdf`、`html`、`md` 文件作为独立概念「产出文件（Output File）」管理，与用户入站「附件（Attachment）」在表结构、存储目录和交互上解耦。产出文件不参与失败消息重发克隆，不自动注入后续模型上下文，且历史产出文件不可被后续轮次覆盖；用户要求修改时，助理在新的回复中产出新版本文件。

产出文件由专门工具 `export_file` 按需触发：用户明确要求导出，或任务天然适合以文件交付（如交互式页面、可打印报告、可保存文档）时调用，普通文本回复不自动生成文件也不额外提供前端一键导出入口。单文件上限 15 MiB，单轮最多产出 5 个文件；同一轮内出现同名文件时自动追加序号去重并保留。已落盘的产出文件在回复中途停止或失败时保留可见；已归档旁聊中的产出文件保持只读（可下载与预览，恢复前不可删除）。

PDF 生成采用静态二进制 `Typst` 配合开源中文字体，避免在 1.6 GB 内存（次账号服务上限 352 MB）的 VPS 上引入无头浏览器或重型办公套件导致 OOM。工具默认接收 Markdown 并经服务端转换后套用中文模板编译，同时允许模型在需要精细排版时直接传入 Typst 源码，也允许直接发布 `/workspace` 中已生成的合规 `%PDF-` 文件。编译失败时返回脱敏错误给模型在当前轮次自愈重试；运行环境未配置 Typst 时服务照常启动，仅在需要文本转 PDF 时返回工具不可用提示。

产出文件下载统一返回 `Content-Disposition: attachment`、`X-Content-Type-Options: nosniff` 与 `Content-Security-Policy: default-src 'none'; sandbox`。仅对 `html` 额外提供 `?preview=1` 页内沙箱弹窗预览：返回 `inline` 与 `Content-Security-Policy: sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:`，严禁 `allow-same-origin` 与外部资源加载（要求模型产出单文件自包含 HTML），同时允许正文普通超链接在浏览器新标签页打开。

用户可在未归档会话中删除单条产出文件的在线原件。删除行为与 [ADR 0009](./0009-delete-online-attachment-original.md) 一致：移除在线原件使之不可再下载或预览，保留回复正文与“文件已删除”标记，不追溯删除旧备份，并在删除确认前提示旧备份可能仍含原件。
