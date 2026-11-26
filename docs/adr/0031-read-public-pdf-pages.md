# 网页正文读取支持公网 PDF

扩展 [ADR 0012](0012-read-search-result-pages.md) 与 [ADR 0028](0028-public-file-download-and-sandbox-limits.md)。

## 路由与安全边界

- `read_web_page` 不再直接拒绝 `.pdf` 链接；当 URL 路径以 `.pdf` 结尾或含 `/pdf/` 特征时，不发送给 AnySearch，而是由宿主进程直接复用 `fetch_url` 的公网地址校验（禁止内网/字面量 IP/带凭据 URL、全量 DNS 公网检查、逐跳重定向重验）拉取字节流，不落盘工作区。
- 普通 URL 仍优先走 AnySearch 正文提取；仅在明确 PDF 特征或确认响应为 `application/pdf` 时走 PDF 解析管线。

## 解析与资源预算

- 拉取的 PDF 字节流交由现有受限文档解析 Worker（`readDocument("pdf", ...)`，独立 V8 堆上限与 15 秒解析超时）提取纯文本。
- 单份公网 PDF 下载上限 20 MB、下载超时 30 秒，与普通网页正文共用每条消息 4 页读取预算，提取结果截断后同样进入 `pageEvidence` 临时上下文隔离，不作为持久工具结果写入会话 JSONL。
