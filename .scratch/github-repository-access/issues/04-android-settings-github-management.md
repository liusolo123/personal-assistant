# 04: Android 设置页「GitHub 代码仓」管理功能

**What to build:** 在 Android 客户端设置页新增「GitHub 代码仓」管理入口与独立管理页面，让用户能够以掩码方式安全保存或更换只读 Fine-grained PAT、测试连接并查看可访问仓库列表与 Token 过期时间、定位连接错误，以及随时一键清除凭据（Web 端不做管理界面）。

**Blocked by:** 01: 账号级 GitHub PAT 凭据存储、连通校验与客户端管理 API

**Status:** done

- [x] Android 设置页新增「GitHub 代码仓」入口项，展示简要状态（如「已连接」或「未配置」），点击进入独立的 GitHub 代码仓管理页。
- [x] 未配置态页面清晰提示所需最小权限（Fine-grained PAT、`Contents: Read-only` 与 `Metadata: Read-only`），提供掩码输入框与「保存并测试」操作，提交期间展示加载状态。
- [x] 已配置态页面展示当前连接状态、最近更新时间、Token 过期时间（当服务端返回时）以及可访问仓库列表（仓库全名、默认分支、私有/公开标识），界面与本地状态永不回显 PAT 明文。
- [x] 已配置态支持「测试连接 / 刷新列表」、「更换 Token」（重新输入掩码新值，永不预填旧值，失败时不丢失当前展示态）以及带二次确认弹窗的「清除 Token」（清除后即时恢复未配置态）。
- [x] 凭据无效、过期、无权限或网络超时时，在页面内联展示服务端返回的清晰错误说明，并允许用户直接重试或更换 Token。
- [x] Android Widget 端到端测试（挂载真实设置页与路由树 + 既有 `Dio` 假适配器）覆盖从设置页进入、未配置保存并展示状态/过期时间/仓库列表、永不回显明文、测试连接与错误内联展示、更换 Token 及二次确认清除全流程。

## Comments

- 实现于 [github_models.dart](../../../clients/android/lib/models/github_models.dart)、[api_client.dart](../../../clients/android/lib/common/api_client.dart)、[github_page.dart](../../../clients/android/lib/routes/github_page.dart)、[settings_page.dart](../../../clients/android/lib/routes/settings_page.dart)、[router.dart](../../../clients/android/lib/common/router.dart)；Widget 测试见 [github_settings_test.dart](../../../clients/android/test/github_settings_test.dart)。
- **设置入口**：设置页新增「GitHub 代码仓」条目，从 `/api/client/v1/github` 读取并展示「已连接 / 未配置」，点击进入独立路由 `/github`；返回设置页后重新拉取状态。
- **未配置态**：说明 Fine-grained PAT 的最小权限（`Contents: Read-only`、`Metadata: Read-only`），提供掩码输入框与「保存并测试」；提交期间按钮显示加载圈，失败时内联展示服务端脱敏原因。
- **已配置态**：展示连接状态、最近更新时间、Token 过期时间（服务端返回时）、最近检查时间，以及可访问仓库列表（仓库全名、默认分支、私有/公开、更新时间）；支持「测试连接 / 刷新列表」「更换 Token」「清除 Token」。
- **Token 安全**：输入框始终 `obscureText`，保存成功后立即清空控制器；更换时也先清空旧值，界面不预填旧 Token，任何状态文本都不包含令牌明文。`PUT /github` 与 `POST /github/test` 的 401 通过 `skipUnauthorizedCallback` 处理，避免把「GitHub Token 无效」误判为设备登录失效。
- **失败保留**：测试连接或更换 Token 失败时只更新内联错误，不清空当前仍有效的连接状态与仓库列表；清除 Token 使用二次确认，成功后立即恢复未配置态。
- 测试覆盖：从设置页进入 GitHub 管理页；错误 Token 被拒；保存成功展示连接状态、过期时间与仓库列表；界面不出现 Token 明文；测试连接失败保留列表并可重试；更换 Token 失败保留旧状态、成功后更新；二次确认清除并回到未配置态。因新增设置项改变了列表高度，[widget_test.dart](../../../clients/android/test/widget_test.dart) 的两处滚动断言补充了 `ensureVisible`。
- 验证：`flutter analyze` 无问题；`flutter test` 全部 33 个测试通过。
