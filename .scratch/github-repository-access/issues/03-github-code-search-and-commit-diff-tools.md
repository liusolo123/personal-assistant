# 03: 仓库代码搜索与提交历史/差异只读工具

**What to build:** 在已有的**单轮版本锁定（Per-Turn Commit Pinning）**与单轮 12 次总预算框架上，补齐仓库内代码搜索、分支近期提交列表与单提交变更 diff 3 个只读工具，使助理能够完整回答「最近改了什么、某段逻辑在哪、某个提交具体改了哪些行」等深度代码排查问题。

**Blocked by:** 02: 对话内仓库浏览与文件只读工具（含零噪声、热生效与单轮版本锁定）

**Status:** done

- [x] 新增 `github_search_code` 只读工具：调用 GitHub Code Search API，强制限定在目标 `owner/repo` 范围内（防止越界搜索全网代码），返回匹配文件路径与代码片段摘要，并在回执中标明其基于默认分支代码索引。
- [x] 新增 `github_get_recent_commits` 只读工具：查询目标 `owner/repo` 在本轮锁定 SHA（或显式指定分支/ref）下的最近 N 条提交（默认 10、上限 30），返回短 SHA、作者、时间与首行提交信息。
- [x] 新增 `github_get_commit_diff` 只读工具：查询目标 `owner/repo` 指定 commit 的变更文件列表、增删行统计与 patch diff，对单次总返回严格执行 32 KB 字节上限与单文件截断保护，并提示模型可按单文件继续读取细节。
- [x] 新增的 3 个工具完整接入既有单轮 12 次总调用预算、15 秒单次请求超时、脱敏结构化错误映射、零噪声动态挂载（未配置 PAT 不注册、后台定时任务不挂载）与公开仓库只读支持。
- [x] 服务端端到端测试（假模型 + 本地假 GitHub REST 服务）覆盖代码搜索 `repo:` 强制限定、最近提交按锁定 SHA 查询、单提交 diff 与超大 diff 32 KB 截断、跨 7 个工具共享 12 次单轮总预算，以及 401/403/429/超时降级。

## Comments

- 实现于 [github-client.ts](../../../src/main-thread/github-client.ts) 与 [github-tool.ts](../../../src/main-thread/github-tool.ts)；测试见 [github-tools.test.ts](../../../test/github-tools.test.ts)。工具自动接入既有 `githubToolkit`、零噪声动态挂载、12 次单轮预算、15 秒超时与后台任务隔离。
- **`github_search_code`**：调用 `/search/code`，请求头使用 `application/vnd.github.text-match+json` 获取片段；查询强制拼接 `repo:owner/repo`。为避免多个 `repo:`/`org:`/`user:`/`owner:` 限定扩大范围，模型传入的搜索词包含这些限定符时直接拒绝且不发送请求；同时校验总查询长度不超过 GitHub 的 256 字符限制。回执明确标注结果基于 GitHub 默认分支索引，不是本轮锁定 commit。
- **`github_get_recent_commits`**：先按既有 `resolvePin` 解析并锁定分支 HEAD，再用该 SHA 调 `/repos/{owner}/{repo}/commits?sha=<pinned>&per_page=N`，确保最近提交列表基于本轮锁定版本；默认 10 条、上限 30 条。显式历史 SHA 仍按历史版本查询。
- **`github_get_commit_diff`**：调用 `/repos/{owner}/{repo}/commits/{commit}`，返回文件状态、增删行统计与 patch。输出严格限制 32 KB：单文件 patch 上限 10 KB，超出时标注“此文件 patch 已截断”；总预算不足时停止追加并提示可用 `github_read_file` 指定该 commit SHA 读取单个文件。上游响应体上限提升到 8 MB 以容纳较大的 diff JSON。
- 测试覆盖：代码搜索强制 `repo:` 限定与越界限定符拒绝、`text-match` 请求头、最近提交按锁定 SHA 查询、单 commit diff、超大 diff 的单文件与总量截断、7 个工具共享 12 次预算（第 13 次拦截）、401/403/429/5xx 脱敏降级，以及真实等待 15 秒的超时降级测试。
