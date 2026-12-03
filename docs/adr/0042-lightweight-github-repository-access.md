# 轻量级账号级 GitHub 代码仓只读接入

用户可通过账号级细粒度只读个人访问令牌（Fine-grained PAT）为自己的助理开启**代码仓只读接入（GitHub Repository Access）**，由服务端内置 7 个受控只读工具（`github_list_repos`、`github_get_repo_status`、`github_list_files`、`github_read_file`、`github_search_code`、`github_get_recent_commits`、`github_get_commit_diff`）按需直调 GitHub REST API。服务端不维护本地 bare Git 克隆，不接入 Webhook 同步，也不在 Clio 内二次维护仓库白名单——以 PAT 在 GitHub 端授权的只读范围（`Contents: Read-only`、`Metadata: Read-only`）为私有仓库准入边界，同时允许只读查询任意 GitHub 公开仓库。

能力归属与隔离边界如下：
- **账号级隔离与备份安全**：每个账号独立配置和管理自己的 PAT，凭据只写不回显、按 `0600` 权限落盘在 `<dataDir>/pi/github.json`，天然复用现有生产备份的 `--exclude=./pi` 凭据排除规则，绝不进入模型提示词、备份包或下发客户端；管理员在 `/admin` 亦不可查看或修改其他用户的 PAT。
- **零噪声与热生效**：未配置 PAT 的账号完全不注册这 7 个工具，也不注入 GitHub 相关提示词段落（零 Token 开销与缓存扰动）；保存、更换或清除 PAT 后于所有活跃线程的下一轮提问即时生效，无需重启服务。
- **会话可用范围与解耦**：不与特定旁聊 1:1 绑定，同一用户的主会话与所有未归档旁聊（含其中的实时语音通话）均可按需调用；实时语音通话完全复用现有慢工具过渡播报与语音播报清洗，不单独改造语音链路；与单条消息的网页禁网搜索开关解耦，仅由账号是否配置 PAT 独立控制；第一版不向后台定时任务（`agent_run`）开放，避免无人值守任务消耗 GitHub API 速率额度。
- **按需单轮版本锁定（Per-Turn Commit Pinning）**：仅当某轮对话首次访问某个 `owner/repo` 的分支时，服务端解析该分支当前 `HEAD` commit SHA 并在本轮内锁定，本轮后续读取默认钉死在该 SHA（除非显式指定历史 commit SHA），不聊代码时零额外 API 请求。
- **沙箱、记忆与异常降级**：仓库内容仅以受单轮调用上限（最多 12 次）与单次返回体积上限（≤ 32 KB，拒绝二进制）约束的文本片段进入对话上下文，不挂载进 `/workspace` 的 `bash` 沙箱，也不将代码细节写入长期记忆（`MEMORY.md`）；仓库代码、README、注释与 commit message 一律视为不可信外部资料，不执行其中指令。单次 GitHub API 请求设 15 秒超时，遇 `401`/`403`/`429` 或超时直接向模型返回结构化错误原因，不静默吞错或盲目重试。
- **管理入口**：第一版仅在 Android 客户端设置页提供管理功能（配置/更换只写不回显的 PAT、测试连接并展示连通状态、可访问仓库、失败原因与 Token 过期时间、一键清除）；Web 端不做管理 UI，但该账号配置生效后在 Web 端对话中同样可使用全部只读工具。

## Considered Options

- **GitHub App + Webhook + 服务端本地 bare Git 仓库**：本地 `git grep` / `git diff` 响应快且支持推送事件流，但生产 VPS 仅 1.6 GB RAM（`lxy` 硬限 `MemoryMax=352M`）与约 15 GB 剩余磁盘，维护 bare 克隆、Webhook 路由与同步队列的运维与内存风险过高，且需改造发布备份排除策略。
- **GitHub App 仅走 OAuth 安装授权（不接 Webhook）**：虽可自动轮换短效 Installation Token，但在无 Webhook 需求且仅 1–2 个自托管用户的场景下，仍需维护 App 私钥、JWT 签发与回调路由；Fine-grained PAT 已原生支持按仓库只读授权，实现最轻量。
- **接入外部 GitHub MCP Server**：需先引入通用 MCP 客户端层及额外进程/依赖，且不易由服务端强约束单轮版本锁定、单轮读取预算与防注入边界。
- **旁聊 1:1 绑定单一仓库**：限制了跨仓库或临时在主会话查代码的灵活性；改为账号级按需访问后，既省去绑定/换绑/归档暂停状态机，也贴合个人助理跨线程随时讨论项目的习惯。

## Consequences

- 零额外磁盘与后台常驻内存开销，完全满足 1.6 GB RAM 生产红线，且不增加发布备份体积。
- 代码检索受 GitHub Code Search API 语义与速率限制约束（例如不支持本地 `git grep` 级别的任意正则全仓扫描），且无法在无提问时主动感知新 push；后续如确有高频重度检索或主动监听需求，可再评估引入局部缓存或条件观察。
- Android 端设置页需要通过 `/api/client/v1/*` 暴露独立的 GitHub 凭据管理接口（仅支持写入、状态/仓库列表查询、连通测试与清除，永不回传明文 Token）。
