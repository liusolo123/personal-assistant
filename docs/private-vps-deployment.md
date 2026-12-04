# VPS 私有部署

## 当前生产环境

生产环境使用 [HTTPS 域名与共享登录入口](#19-同域名账号隔离上线)，不是 Tailscale。Nginx 负责 HTTPS，共享入口负责登录与分流。入口和后端之间使用受文件权限保护的本机套接字，不监听 `4173`。不要给站点添加绕过认证的反向代理。

| 项目 | 当前值 |
| --- | --- |
| 网页入口 | `https://chat.liusolo.top/`（网页登录名 `assistant`、`lxy`） |
| VPS 公网 IPv4 | `47.108.165.132` |
| SSH | `ssh root@47.108.165.132`（使用已配置的 SSH 密钥） |
| 应用监听 | `/run/assistant-isolation/` 下的本机套接字 |
| 服务 | `assistant-web.service`、`personal-assistant.service`、`personal-assistant-lxy.service`，各用独立系统账号 |
| Node | `/opt/personal-assistant/node/bin/node` |
| 发布链接 | `/opt/personal-assistant/current` |
| 当前发布 | `/opt/personal-assistant/releases/20261204-github-repository-access-02`（2026-12-04 发布） |
| 数据目录 | `/var/lib/personal-assistant` 与 `/var/lib/personal-assistant-lxy`；入口认证库另存于 `/var/lib/assistant-web` |
| Nginx 站点 | `/etc/nginx/sites-enabled/chat-liusolo` → `/etc/nginx/sites-available/personal-assistant-shared` |

本文不保存 SSH 私钥、网页登录密码或模型密钥。

## 1. 准备发布内容

前提：Linux VPS 使用 systemd；有部署账号和 `sudo`；Node `>=22.19.0` 和 npm 已在 VPS 安装，Node 位于系统级的 `/usr/local/bin` 或 `/usr/bin`。不要让服务依赖部署用户的 nvm 或 shell 配置。VPS 能访问所选模型的服务端点。

需要指定模型时，用 systemd 服务覆盖配置设置 `ASSISTANT_MODEL=provider/model-id` 并重启。未设置时沿用 Pi 的选择；设置了未知模型或未配置该供应商的凭据时，启动报错，不静默选用其他模型。供应商是否开放该模型仍需发一条验收消息验证。

在本地仓库根目录打包当前的主会话实现，包括尚未提交的源码。每次发布换一个未使用的 `release_id`（只用字母、数字、点、下划线和连字符）：

```sh
release_id=20261122-01
bundle="${TMPDIR:-/tmp}/personal-assistant-$release_id.tar.gz"
COPYFILE_DISABLE=1 tar -czf "$bundle" package.json package-lock.json src/main-thread web/main-chat deploy/personal-assistant.service
tar -tzf "$bundle"
```

检查列表后，用 SCP 上传到已确认的 VPS 部署账号。不要上传仓库根目录、`node_modules`、本地数据、环境文件或模型凭据。以下操作均在 VPS 执行。

## 2. 安装并启动

首次创建专用非 root 账号和目录。运行用户能写数据，不能改发布代码；备份目录仅 root 可访问。

```sh
sudo useradd --system --user-group --home-dir /var/lib/personal-assistant --shell "$(command -v nologin)" personal-assistant
sudo install -d -m 0755 -o root -g root /opt/personal-assistant/releases
sudo install -d -m 0700 -o personal-assistant -g personal-assistant /var/lib/personal-assistant /var/lib/personal-assistant/pi
sudo install -d -m 0700 -o root -g root /var/backups/personal-assistant
```

用部署账号安装依赖，不用 root 安装。下方假设发布包放在部署账号的家目录，每次用全新的暂存目录和发布目录。逐块执行，遇错先处理再继续。

```sh
release_id=20261122-01
stage=$(mktemp -d)
release="/opt/personal-assistant/releases/$release_id"
tar -xzf "$HOME/personal-assistant-$release_id.tar.gz" -C "$stage" &&
  (cd "$stage" && umask 022 && npm ci --omit=dev --ignore-scripts)
```

```sh
sudo mkdir -m 0755 "$release" &&
  sudo cp -R "$stage/." "$release/" &&
  sudo chown -hR root:root "$release" &&
  sudo chmod -R a+rX,go-w "$release"
```

在 VPS 上用服务账号新建 `auth.json`，保持权限 `0600`。只配置本次部署所用供应商，不复制整个本机 Pi 配置。模板如下，`provider-id` 和 `key` 的值由部署者在 VPS 上替换；自定义供应商的 `models.json` 放同一目录，也按凭据保护。不要把凭据放到聊天、命令参数、发布包或 Git 中。

```sh
sudo -u personal-assistant sh -c 'umask 077; exec vi "$1"' sh /var/lib/personal-assistant/pi/auth.json
sudo chmod 0600 /var/lib/personal-assistant/pi/auth.json
```

```json
{
  "provider-id": { "type": "api_key", "key": "在 VPS 编辑器中填写" }
}
```

启用开机启动。单元直接运行 `npm run start:main` 所用的 Node 入口，不启动旧原型。`current` 链接可切换，数据目录不随版本变化。

```sh
sudo ln -s "$release" /opt/personal-assistant/current.next &&
  sudo mv -Tf /opt/personal-assistant/current.next /opt/personal-assistant/current &&
  sudo install -m 0644 "$release/deploy/personal-assistant.service" /etc/systemd/system/personal-assistant.service &&
  sudo systemd-analyze verify /etc/systemd/system/personal-assistant.service &&
  sudo systemctl daemon-reload &&
  sudo systemctl enable --now personal-assistant.service
```

```sh
systemctl is-enabled personal-assistant.service
systemctl is-active personal-assistant.service
ps -o user:24=,group:24=,args= -p "$(systemctl show -p MainPID --value personal-assistant.service)"
sudo ss -ltnp 'sport = :4173'
curl --noproxy '*' -fsS http://127.0.0.1:4173/api/main
```

预期：`enabled`、`active`，进程用户和组都是 `personal-assistant`，4173 只列出 `127.0.0.1:4173`。空主会话返回 `threadId: "main"` 和空 `requests`；API 成功不代表真实模型已接通。

## 3. 配置私有入口

在 VPS 安装 Tailscale 并启动 `tailscaled`，用 `sudo tailscale up` 加入手机所用的私有网络（tailnet）。启用 MagicDNS 和 HTTPS。先在访问策略里只允许指定用户或设备访问此 VPS 的 TCP 443；检查默认全通规则和其他宽泛规则，因为增加一条窄规则不会覆盖已有的放行。保留其他服务所需权限，不盲目替换整个策略。可用专用 VPS 标签限定目标。该节点不要运行 Funnel，也不要给应用添加公网 DNS、代理或防火墙转发。

确认 443 没有需要保留的 Serve/Funnel 配置。在 VPS 运行：

```sh
sudo systemctl enable --now tailscaled
sudo tailscale serve --bg --https=443 http://127.0.0.1:4173
tailscale serve status
tailscale funnel status
```

使用 Serve 输出的 `https://…ts.net/` 地址，不是 VPS 公网 IP。检查状态显示此入口仅限 tailnet，没有公开发布。从已授权设备实时检查 SSE；连接建立后应立即看到 `event: snapshot`，随后每约 15 秒有心跳。快照含历史，不要把输出粘贴到工单。

```sh
curl -fsS -N 'https://<Serve 输出的主机名>/api/main/events'
```

## 4. 升级、日志与备份

升级前先等当前回复完成并做同批备份。用新发布 ID 重做打包和依赖安装，保留上一版；停止服务再切换 `current` 并安装新单元，运行 `systemd-analyze verify`、`systemctl daemon-reload`，然后 `sudo systemctl start personal-assistant.service`。复查页面、历史和流式连接。回退时执行相同的停止、切换和启动流程；如版本间数据不兼容，改用升级前的整组备份，不能混配两批文件。

```sh
sudo systemctl restart personal-assistant.service
sudo journalctl -u personal-assistant.service -n 100 --no-pager
sudo journalctl -u personal-assistant.service -f
```

若日志报告 `main thread session file is missing` 或 `session identity does not match`，先停止服务，确认数据路径并找同批备份，不删除队列来强制生成空会话。修好后若触发过启动频率限制，先 `sudo systemctl reset-failed personal-assistant.service` 再启动。只读历史正常但新请求显示失败时，先检查所选供应商的认证和 VPS 出站连接；不要输出凭据文件。

**一致备份：** `main-queue.db` 记录请求与会话身份，`main.jsonl` 记录对话。`threads.db`、`threads/`、`MEMORY.md`、`memory.db` 和保存共享目标及训练记录的 `goals.db` 都属于同一份状态。例如，若队列和对话复制时间不同，队列可能标记完成，但备份中的对话没有对应回复。等所有会话的回复和队列处理完，停服务后把状态目录一次打包；保留可能存在的 SQLite 辅助文件。未聊过的会话可以没有 `main.jsonl`，还未保存记忆时可以没有 `MEMORY.md`。整个 `pi/` 不进这份备份，模型配置和凭据（含 `pi/auth.json`、`pi/models.json` 与 `pi/github.json`）用独立的受控渠道管理。

```sh
backup="/var/backups/personal-assistant/main-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
sudo systemctl stop personal-assistant.service &&
  sudo sh -ec 'umask 077; tar --exclude=./pi --exclude="./web-auth.db*" -czf "$1.partial" -C /var/lib/personal-assistant .; tar -tzf "$1.partial"; mv -T "$1.partial" "$1"' sh "$backup"
sudo systemctl start personal-assistant.service
```

备份失败时不要把 `.partial` 当作备份，确认失败原因并恢复服务。恢复前先停止服务并将当前数据目录整体移走保留，解包到新的空数据目录，不覆盖旧 SQLite 文件；为目录和文件恢复服务账号所有权与私有权限，再用独立来源还原 `pi/` 配置。启动后检查原主会话历史和日志。备份含聊天正文，不进仓库、不作为验收附件。

## 5. 实机验收

1. 在 VPS 验证开机启用、非 root 进程和回环监听。用浏览器网络面板确认页面、历史和 SSE 都来自私有地址，响应不含模型凭据；`/pi/auth.json`、`/pi/models.json` 和 `/pi/github.json` 返回 `404`。不导出带正文的网络日志。
2. 用手机蜂窝网络，关闭 Tailscale 后确认私有地址打不开，并从非 tailnet 网络确认 VPS 公网地址没有暴露助理的 4173 或 HTTPS 服务。重新启用 Tailscale，确认私有地址可用。
3. Mac 关机，在手机上发送一条验收消息，看到真实模型回复分段显示并完成。等回复结束后，从独立终端、VPS 控制台或手机 SSH 重启服务；手机重新打开同一地址，确认验收消息及回复仍在原主会话，且没有重复消息。
4. 在工单 03 记录日期、系统和 Node 版本、进程及端口检查、非私有网络访问结果、真实模型流式和重启结果。不记录主机凭据或聊天正文。未做实机检查不得结单。

## 6. 生产入口：HTTPS 域名加登录认证

本节的 Basic Auth 安装命令用于原入口。当前入口使用表单登录，升级和回退按第 9 节操作。

`chat.liusolo.top` 复用现有 Nginx 和证书，助理仍只监听 `127.0.0.1:4173`。此方案跳过第 3 节；域名可从公网访问，但页面、历史和流式接口都必须登录。域名配置和凭据工具在 `deploy/`，采用此方案时把这两个文件也加入发布包。此 VPS 的 Node 安装在 `/opt/personal-assistant/node`，不改变系统默认版本。

在 VPS 的交互终端用 root 执行 `bash /opt/personal-assistant/current/deploy/configure-domain-access.sh`，输入新生成的 OpenCode Go 密钥和至少 20 字符的独立网页登录密码。脚本不回显值。模型凭据只写入服务账号的 `pi/auth.json`，Nginx 只保存网页登录密码的哈希。重启助理后，从回环地址验证真实模型回复完成，并收到多个 `delta` 事件，再动现有域名。

切换前保存当前 `chat.liusolo.top` 站点配置及其启用链接。用 `deploy/chat.liusolo.top.nginx.conf` 替换这一个站点的配置，先 `nginx -t` 再 `systemctl reload nginx`。验证 HTTP 跳 HTTPS，匿名访问页面、历史和 SSE 都返回 `401`，登录后页面和 SSE 正常，模型配置路径返回 `404`。失败就还原站点配置，再测试并重载 Nginx。检查成功后再停止旧聊天后端和相关定时器，不删除数据或证书；记录曾停止的单元，回退时先恢复它们。

模型有两层配置：`/etc/systemd/system/personal-assistant.service.d/20-model.conf` 中的 `ASSISTANT_MODEL=opencode-go/deepseek-v4.1-flash` 只是静态回退值；实际生效的是 `/var/lib/assistant-web/admin.db` 经 `/_internal/model-policy` 热下发的账号级 `model-policy.json`（2026-11-28 复核时两账号默认 `baidu/deepseek-v4.1-flash-1017`）。旧站点配置仍在 `/etc/nginx/sites-available/chat-liusolo`。回退旧入口时，先 `systemctl enable --now chatgate.socket dsh-web.service dsh-web-love.service dsh-watchdog.timer`，再把 `sites-enabled/chat-liusolo` 链接指回旧站点配置，执行 `nginx -t` 和 `systemctl reload nginx`。不要删除两个服务的历史或凭据。

安卓用蜂窝网络访问 `https://chat.liusolo.top/`，浏览器登录名为 `assistant`；先在无痕窗口拒绝登录，确认无法读取对话，再登录验证 Mac 关机后的真实流式回复和服务重启后的历史。用这些结果替换第 5 节的 tailnet 连通性检查，其他验收要求不变。

## 7. 附件升级验收

- 发布前保存当前 `current` 指向、站点配置和启用链接，并按第 4 节停服务备份。主会话和旁聊各自的 `main-queue.db` 保存附件元数据和未迁移的旧原件；新原件在各会话的 `attachment-originals/`。数据库、SQLite 辅助文件、JSONL、附件目录和工作区须同批备份。不要单独恢复数据库或只复制 JSONL。备份可能带回已删除的原件。
- 域名入口使用 `client_max_body_size 20m`。浏览器逐个上传，应用另外限制单图 5 MiB、单文档 20 MiB、每条原件合计 50,000,000 字节；不需要把 Nginx 请求上限提高到 50 MB。测试并重载配置后，从未登录的客户端验证附件 `GET`、`PUT` 和 `DELETE` 都返回 `401`。
- 用安卓实机和非敏感样本发送图片、PDF、DOCX、XLSX、PPTX 和 Markdown。要求真实模型读出图片中的标识、引用文档位置，说明扫描页未读取。重启后核对原件下载；删除一份测试原件后检查原回复不变，下载返回 `404`。不以本地假模型或窄屏测试替代线上验收。
- 若发布后需要回退，先停止服务并保留升级后的整个状态目录，再恢复发布链接和同批升级前备份；验证恢复后的历史，再启动对外入口。不要把旧版本连接到已经写入附件消息的数据库并继续写入。

### 2026-11-23 附件首版发布

- 当次发布为 `/opt/personal-assistant/releases/20261123-attachments`，上一版保留在 `/opt/personal-assistant/releases/20261123-independent-goals-02`。
- 回滚资料位于 `/var/backups/personal-assistant/attachments-20261123T114636Z/`：`state.tar.gz` 为停服备份，`state.sha256` 为已校验的摘要，`nginx-site.conf` 和 `nginx-enabled-link` 保存切换前的站点配置及链接。线上凭据目录 `pi/` 不在备份中，部署未修改线上凭据。
- VPS 隔离实例使用当前线上模型，验证了 PNG 读图、PDF 第 1 页标识提取、第 2 页无文字提示、原件下载与删除。正式切换后会话快照一致，服务正常，应用仅监听回环；Nginx 配置检查通过，公网 HTTP 跳 HTTPS，匿名访问页面、SSE 及附件 `GET`、`PUT`、`DELETE` 均为 `401`。
- 待验收：从安卓实机登录生产站点，发送各格式样本，复查服务重启后的原件下载与删除。

### 2026-11-23 附件追问修复发布

- 当次发布为 `/opt/personal-assistant/releases/20261123-attachment-followup`，上一版 `/opt/personal-assistant/releases/20261123-attachments` 保留。只替换了会话处理和请求存储两个源码文件，无数据库迁移；未修改 systemd 单元、Nginx 配置或生产凭据。
- 本次停服备份位于 `/var/backups/personal-assistant/attachment-followup-20261123T122809Z/`。`state.tar.gz` 和 `state.sha256` 已校验，`previous-release` 记录原发布路径。归档保留会话数据库和历史，排除凭据目录 `pi/`。
- 主会话与四个旁聊的快照摘要在切换前后完全一致。服务正常，应用仍只监听 `127.0.0.1:4173`；公网匿名访问附件接口的 `GET`、`PUT` 和 `DELETE` 均返回 `401`。
- VPS 隔离实例使用生产所选模型和合成 Markdown 验证：上传单份附件并附言“这是我之前的运动记录”，紧接着发送“帮我分析”，回复正确引用文中的距离和耗时。未读取生产附件，也未向正式聊天写入测试消息。

## 8. Pi 工作目录工具

生产通过 systemd 的 `30-workspace-tools.conf` 设置 `ASSISTANT_WORKSPACE_TOOLS=1`，启用 `read`、`bash`、`edit`、`write`。这项配置以 Linux 的 `/usr/bin/bwrap` 和非特权用户命名空间为前提。每个会话的工作文件保存在 `/var/lib/personal-assistant/workspaces/<会话 ID>/`（主会话 ID 为 `main`），工具内部使用 `/workspace`。其他会话目录、应用状态和模型凭据不挂进工具进程；命令使用独立的网络空间，不能访问 VPS 服务或外网。仅当前任务选中的新附件，以只读文件出现在 `/workspace/attachments/<附件 ID>/<文件名>`，不挂载草稿或整个原件目录。

### 2026-11-23 四个工具启用

- 当次版本 `/opt/personal-assistant/releases/20261123-pi-workspace-tools`，上一版 `/opt/personal-assistant/releases/20261123-attachment-followup`。安装了 Ubuntu 的 `bubblewrap` 系统包，未修改 Nginx 或模型凭据。
- 停服备份：`/var/backups/personal-assistant/pi-workspace-tools-20261123T132503Z/`。归档和摘要已校验，排除 `pi/`。切换前后主会话及四个旁聊的快照一致；服务正常，应用只监听 `127.0.0.1:4173`，公网匿名访问仍返回 `401`。
- VPS 使用生产账号及同样的 systemd 限制，通过 Pi 会话实际调用四个工具，验证工作目录内的操作、外部路径及符号链接隔离，并检查网络空间与宿主机不同。未向生产聊天写入测试消息。
- 回退时先停服，移走 `/etc/systemd/system/personal-assistant.service.d/30-workspace-tools.conf`，把 `current` 指回上一版，运行 `systemctl daemon-reload` 后启动。没有数据库迁移；保留 `workspaces/`，不要把旧备份覆盖到新数据上。

### 2026-11-23 附件工作区与任务续接发布

- 发布 `/opt/personal-assistant/releases/20261123-workspace-attachments`，保留上一版 `/opt/personal-assistant/releases/20261123-pi-workspace-tools`。本次未修改 Nginx、systemd 配置、模型选择或生产凭据。
- 停服备份 `/var/backups/personal-assistant/workspace-attachments-20261123T135435Z/`。`state.tar.gz` 摘要已校验，归档排除 `pi/`。主会话和四个旁聊切换前后快照摘要一致；服务仅监听 `127.0.0.1:4173`，匿名附件 `GET`、`PUT`、`DELETE` 都返回 `401`。
- VPS 隔离实例使用 `opencode-go/deepseek-v4.1-flash` 验证了先提任务后补传、先传后要求分析与记录，两种顺序均读取 Markdown 并写入对应的测试训练。另验证下载、删除和只读挂载，不在正式会话写测试消息。未做安卓实机验收。
- 此版 SQLite 新增文件摘要字段，旧版仍能访问原有数据库原件，但不能正确识别或删除新落盘附件。发布后已接收新附件时，不得直接切旧版继续写，也不得用旧备份覆盖新状态。先保留升级后完整状态，再向前修复或做经过验证的数据转换。备份恢复须作为单独操作确认。

## 9. 表单登录切换与回退

账号仍为 `assistant`。「保持登录 30 天」默认不选中；选中后从登录起算 30 天，访问不会续期。不勾选时使用浏览器会话 Cookie，服务端最多保留 12 小时。退出只撤销当前浏览器的登录；换密码撤销全部网页登录。

1. 暂存完整的新发布，保留 `current`、systemd 和 Nginx 不动。在 VPS 的 root 交互终端执行 `bash /opt/personal-assistant/releases/<发布 ID>/deploy/configure-web-login.sh`，输入两次网页登录密码。设置或修改密码时，密码至少 9 个字符，包含至少一个英文字母和一个数字。脚本不回显，也不修改模型凭据或 Basic Auth 文件。
2. 等所有会话的回复和队列清空，记录当前发布路径并按第 4 节备份。另保存当前 Nginx 站点文件和启用链接；保留原 Basic Auth 凭据文件供回退。
3. 保持 Nginx 的 Basic Auth 生效，安装暂存版的 `40-web-form-auth.conf` 到 `/etc/systemd/system/personal-assistant.service.d/`，切换 `current`，运行 `systemctl daemon-reload` 后启动。检查服务正常且仍只监听回环地址。直接访问回环 `/` 应跳转到 `/login`；`/login` 应返回 `200`；历史、流式连接和附件请求均应返回 `401`。
4. 用暂存版的 `chat.liusolo.top.form.nginx.conf` 替换 `/etc/nginx/sites-available/personal-assistant-chat`，运行 `nginx -t` 后重载。验证公网 HTTP 跳 HTTPS，HTTPS 首页跳登录页，匿名 API、SSE 与附件请求返回 `401`，响应不含 Basic Auth 挑战。用户在浏览器验证登录、历史、刷新后保持登录和侧栏的退出按钮。

换密码时，在 VPS 的 root 交互终端执行 `bash /opt/personal-assistant/current/deploy/configure-web-login.sh`。无需重启，不影响聊天数据。`web-auth.db` 及其 SQLite 辅助文件不进入聊天备份；不要从旧备份恢复它们，否则可能恢复已撤销的登录。恢复聊天状态时从当前受控来源配置密码，重新登录。

回退时先还原 Basic Auth 站点配置、通过 `nginx -t` 并重载，验证匿名请求受到 Basic Auth 保护。再停止应用，移走 `40-web-form-auth.conf`，恢复 `current`，运行 `systemctl daemon-reload` 后启动。认证切换不迁移聊天数据库，不用旧备份覆盖新聊天状态。重新上线表单前应再次设置密码，避免恢复旧浏览器的登录。

### 2026-11-23 表单登录上线

- 当次发布为 `/opt/personal-assistant/releases/web-form-login-01`，上一版保留在 `/opt/personal-assistant/releases/20261123-workspace-attachments`。
- 切换前的停服备份和 Nginx 配置保存在 `/var/backups/personal-assistant/web-form-login-20261123T155311Z-4DXq2D/`，归档摘要已校验；不包含模型凭据或网页登录数据库。
- 已从外网验证 HTTP 跳转 HTTPS、首页跳转登录表单，且无 Basic Auth 挑战。匿名会话、目标、记忆、流式连接和附件接口返回 `401`。未向生产会话发送测试消息，登录后的实机验收由用户进行。

## 10. 助理回复 Markdown 上线

- 2026-11-24（北京时间）发布 `/opt/personal-assistant/releases/20261124-reply-markdown`，上一版为 `/opt/personal-assistant/releases/web-form-login-01`。只更新网页和静态资源路由，不改登录、Nginx、模型配置或聊天数据格式。刷新后既有助理回复也会排版。
- 切换前确认 5 个会话队列没有待处理请求。停服备份保存在 `/var/backups/personal-assistant/reply-markdown-20261123T164315Z-rq7bPd/`，已校验摘要，排除 `pi/` 和 `web-auth.db` 及其辅助文件。
- 在 VPS 上以服务账号验证新版本可提供网页、样式、渲染脚本及 Markdown 解析库；外网确认首页跳转登录表单、匿名会话及渲染资源仍拒绝访问。未向生产会话发送测试消息。
- 回退时等回复结束，停止服务，将 `current` 指回上一版，再启动服务。不修改表单认证配置，也不从备份覆盖聊天数据或登录会话。

## 11. AnySearch 发布与回退

2026-11-24 生产切换至 `/opt/personal-assistant/releases/20261124-anysearch-01`，上一版 `/opt/personal-assistant/releases/20261124-reply-markdown` 保留。切换前停服备份 `/var/backups/personal-assistant/anysearch-20261124T061027Z-WhB8zP/`，摘要已校验，归档不含模型凭据或网页登录数据库。systemd 主单元、登录、Nginx 和聊天数据格式均未改动。

1. VPS 已预置仅 root 可读写的 `/etc/personal-assistant/anysearch.env`（`0600`），以及默认关闭搜索的 `/etc/systemd/system/personal-assistant.service.d/50-anysearch.conf`。在本机终端运行下面一行，再在提示中粘贴密钥并回车。输入不回显；命令只写入密钥，不启用搜索、不重启。不要把实际值放在命令行、聊天、Git 或发布包内。

   ```sh
   ssh -t root@47.108.165.132 'IFS= read -rsp "AnySearch API key: " key || exit 1; printf "\n"; [[ $key =~ ^[A-Za-z0-9._~+/=-]+$ ]] || { echo "Invalid or empty key" >&2; exit 1; }; tmp=$(mktemp /etc/personal-assistant/.anysearch.XXXXXX) && printf "ANYSEARCH_API_KEY=%s\n" "$key" > "$tmp" && mv -Tf "$tmp" /etc/personal-assistant/anysearch.env && echo "AnySearch key saved"'
   ```

2. 等主会话与旁聊均空闲，按第 4 节停服并校验备份，记录当前链接。确认密钥文件已就绪后，将 `/etc/systemd/system/personal-assistant.service.d/50-anysearch.conf` 的开关改为 `1`，启用后的配置如下。将 `current` 原子切换到候选版本，重新加载 systemd 并启动服务。检查回环监听、匿名拒绝、已登录历史和流式连接。

   ```ini
   [Service]
   EnvironmentFile=-/etc/personal-assistant/anysearch.env
   Environment=ASSISTANT_WEB_SEARCH=1
   ```

3. 用所有者登录，在主会话和旁聊发送少量无私密信息的验收消息，覆盖普通网页、批量、垂类及「只查学术来源」和「优先查学术来源」。检查实际引用和 AnySearch 账户用量，只记录用量差值和调用结果。确认没有网页正文工具，检查搜索日志只有调用类型、耗时和错误类别。真实凭据和调用不进入自动化测试。
4. **关闭搜索。** 等回复结束，将 `50-anysearch.conf` 的开关值改成 `0`，运行 `systemctl daemon-reload` 和 `systemctl restart personal-assistant.service`。确认搜索工具不再可用，验收消息不产生 AnySearch 调用，普通回复与历史仍可用。重新启用时恢复为 `1` 并重新加载、重启。
5. **回退发布。** 等回复和队列清空，停止服务，把 `50-anysearch.conf` 移出 drop-in 目录，再将 `current` 指回上一版。运行 `systemctl daemon-reload` 并启动服务，复查登录、历史与流式回复。回退不覆盖聊天状态，也不改网页登录配置。

2026-11-24 验收：主会话和旁聊共观察到 3 次普通网页子查询、1 次学术目录和 1 次学术查询，均成功；引用链接与工具结果一致。账单扣量待在 AnySearch 账户侧核对。随后在 `20261124-neoclassic-chat` 上关闭搜索，确认历史与普通回复可用且没有 AnySearch 调用，之后恢复开启。开关不控制工作区命令工具，也不提供全局断网。

## 12. 新古典主义聊天界面上线

- 2026-11-24（北京时间）发布 `/opt/personal-assistant/releases/20261124-neoclassic-chat`，基于当时运行的 `20261124-anysearch-01`。仅更新聊天页面、样式、字体和静态资源路由，未改数据格式、登录、Nginx、模型或 AnySearch 配置。
- 切换前后核对了 5 个会话队列，均无待处理或进行中的请求。停服备份位于 `/var/backups/personal-assistant/neoclassic-chat-WOJWF07k/`，摘要已校验，不含 `pi/` 和 `web-auth.db` 及其辅助文件。
- 已用服务账号验证新版页面、样式和字体可读取；公网 HTTPS 登录正常，且未登录请求不能读取聊天接口或新增资源。未在生产会话发送验收消息。
- 若仅回退界面，等队列清空后停止服务，把 `current` 指回 `20261124-anysearch-01`，再启动服务。不覆盖数据，不改 AnySearch 的 drop-in 配置。

## 13. AnySearch 网页正文读取上线

- 2026-11-24（北京时间）发布 `/opt/personal-assistant/releases/20261124-anysearch-extract-01`。仅更新 AnySearch 客户端、搜索工具和会话上下文处理；保留界面、登录、密钥和搜索开关配置。不迁移数据。
- 切换前后核对 6 个会话队列，均无待处理或进行中的请求。停服备份 `/var/backups/personal-assistant/anysearch-extract-20261124T065811Z-XH6LEE/` 已校验，归档不含 `pi/` 或网页登录数据库。
- 本地 16 条搜索测试通过。候选版在 VPS 上以服务账号调用真实 AnySearch 提取公开文档，约 1.9 秒得到正文并按上限截断。切换后公网登录页为 `200`、匿名 API 为 `401`，助理只监听回环地址，AnySearch 仍开启。未向生产聊天写入测试消息。
- 回退正文读取时，等队列空闲、停止服务，将 `current` 指回 `/opt/personal-assistant/releases/20261124-neoclassic-chat` 后启动。不覆盖聊天状态，也不改 AnySearch 开关；回退后仍能搜索摘要。

## 14. 公开网页直读上线

- 2026-11-24（北京时间）发布 `/opt/personal-assistant/releases/20261124-anysearch-direct-read-01`。只替换搜索工具文件，允许直接提交公开网页链接，不再要求链接来自当前消息的搜索结果。没有修改配置、依赖或数据格式。
- 候选版在 VPS 上以服务账号直接调用 `read_web_page`，未先搜索，约 1.5 秒从 AnySearch 取得正文。正文按上限截断，工具返回值只有回执。没有向生产聊天写入测试消息。
- 停服前后核对 6 个队列均空闲；备份 `/var/backups/personal-assistant/anysearch-direct-read-20261124T070852Z-1LMUbF4f/` 已校验。新版服务正常运行，仍仅监听回环地址，HTTPS 登录页返回 `200`，未登录的聊天 API 返回 `401`。
- 回退时等队列空闲，停止服务，把 `current` 指回 `/opt/personal-assistant/releases/20261124-anysearch-extract-01` 后启动。不还原数据或修改 AnySearch 配置；回退后正文读取重新限定为本条消息的搜索结果。

## 15. AnySearch 搜索时限与诊断上线

- 2026-11-24（北京时间）发布 `/opt/personal-assistant/releases/20261124-anysearch-timeout-01`。普通、批量和垂类的单条请求及目录查询均改为最多等待 30 秒；正文提取仍为 35 秒。超时日志注明是本地等待到期，还是 AnySearch 返回 HTTP 408 或 504，不记录查询词、链接、响应内容或凭据。
- 本地检查和 16 项定向测试通过。VPS 候选版在模拟服务延迟约 9 秒后成功取得搜索结果，真实 AnySearch 返回 5 条结果。未发生产聊天测试消息。上线后服务正常，登录页返回 `200`，匿名聊天 API 返回 `401`。
- 切换前 6 个队列均空闲；停服备份 `/var/backups/personal-assistant/anysearch-timeout-20261124T072030Z-3V9szhPA/` 已校验。回退时等队列空闲，停止服务，把 `current` 指回 `/opt/personal-assistant/releases/20261124-anysearch-direct-read-01` 后启动，不还原数据或修改 AnySearch 配置。

## 16. 白蓝聊天界面上线

- 2026-11-24（北京时间）发布 `/opt/personal-assistant/releases/20261124-apple-blue-chat`。基于 `20261124-anysearch-timeout-01`，只替换聊天页面和聊天专用样式，不改共享样式、应用逻辑、配置或数据格式。
- 切换前和停服后均确认 6 个会话队列空闲。备份 `/var/backups/personal-assistant/apple-blue-chat-FKogmLZw/` 已校验，归档不含 `pi/` 或网页登录数据库。
- 已验证新版页面和样式可由服务账号读取。公网登录页返回 `200`，匿名聊天接口和新版样式返回 `401`。本地静态检查及 8 项相关测试通过，未登录生产站点或发送验收消息。
- 回退时等队列空闲，停止服务，把 `current` 指回 `/opt/personal-assistant/releases/20261124-anysearch-timeout-01` 后启动。不还原数据或修改配置。

## 17. 目标与记忆白蓝界面上线

- 2026-11-24（北京时间）发布 `/opt/personal-assistant/releases/20261124-apple-blue-management`。基于 `20261124-apple-blue-chat`，只更新目标和记忆页面、样式及静态资源路由，不改聊天界面、应用配置或数据格式。
- 停服前后 6 个会话队列均空闲；备份 `/var/backups/personal-assistant/apple-blue-management-eoYpImCA/` 已校验，归档不含模型凭据或网页登录数据库。
- 已用服务账号验证候选版页面和样式可读取。上线后服务仅监听回环地址，公网目标和记忆入口按预期跳转至登录页，匿名样式请求返回 `401`。未登录生产站点或写入测试数据。
- 回退时等队列空闲，停止服务，把 `current` 指回 `/opt/personal-assistant/releases/20261124-apple-blue-chat` 后启动。不还原数据或修改配置。

## 18. 对话模型维护长期记忆上线

- 2026-11-24（北京时间）发布 `/opt/personal-assistant/releases/20261124-model-memory-01`。基于 `20261124-apple-blue-management`，仅替换记忆、会话接入和管理页相关文件；未修改模型选择、依赖、systemd、Nginx、登录或搜索配置。
- 本地 `npm run check` 与 14 项记忆测试通过。VPS 隔离实例使用 `opencode-go/deepseek-v4.1-flash`，验证主会话和旁聊无需说「记住」即可自动写入、更正原条目、两次独立迹象形成推测、明确引用前文、个人事实无需二次确认、短期信息和合成凭据不写入，以及忘记后旧消息不重建记忆。未向生产会话发送验收消息。
- 切换前后均核对停服边界上的 6 个会话队列为空。停服备份 `/var/backups/personal-assistant/model-memory-20261124-2hmO347T/` 已校验，排除模型凭据及网页登录数据库。上线后服务正常，只监听 `127.0.0.1:4173`；公网登录页返回 `200`，匿名记忆接口返回 `401`。
- 如需回退，等队列空闲，停止服务，把 `current` 指回 `/opt/personal-assistant/releases/20261124-apple-blue-management` 后启动。保留当前数据，不用旧备份覆盖上线后的聊天或记忆。

## 19. 同域名账号隔离上线

- 2026-11-24（北京时间）发布 `20261124-isolated-accounts-01`。`assistant` 的原密码校验值不变，旧网页登录已撤销，须重新登录一次。`lxy` 从空白开始，使用相同的模型与搜索功能、供应商凭据和额度。
- 原实例 6 个队列在切换前和停服后均为空。停服备份 `/var/backups/personal-assistant/isolated-accounts-gI97ce/assistant-data.tar.gz` 已校验，不包含模型凭据或网页登录数据库。验收确认原主会话历史仍可由原实例读取；公网 `lxy` 登录、空白主会话、目标、记忆、实时连接和退出均正常。未向生产聊天发送验收消息。
- 两个临时实例在同机各处理 10 MiB 附件并完成模拟回复，最低可用内存约 318 MiB，未使用交换空间或触发内存限制。`lxy` 的内存上限为 352 MiB，不使用交换空间；这不是所有附件或工作区负载的容量保证。

在 VPS root 终端执行以下命令。换密时输入两次，不回显；只撤销 `lxy` 的网页登录。停用会撤销该账号的登录并停止实例，不删除其数据。

```sh
bash /opt/personal-assistant/current/deploy/configure-shared-web-login.sh lxy
bash /opt/personal-assistant/current/deploy/set-lxy-access.sh disable
bash /opt/personal-assistant/current/deploy/set-lxy-access.sh enable
```

如果共用入口必须回退，先等队列清空并停用 `lxy`，停掉 `assistant-web.service` 和原实例，将 `current` 指回 `20261124-model-memory-01`，移出原实例的 `60-private-backend.conf`，恢复站点启用链接指向 `personal-assistant-chat`。重新加载 systemd、启动原实例，通过 `nginx -t` 后重载 Nginx。不要覆盖任一用户的数据或恢复旧认证库。

## 20. 记忆条目分类与跨会话推测上线

- 2026-11-25（北京时间）发布 `/opt/personal-assistant/releases/20261125-memory-entry-kinds-01`，上一版 `/opt/personal-assistant/releases/20261124-isolated-accounts-01` 保留。未修改依赖、systemd 单元、Nginx 配置、登录或搜索配置。
- 本地 `npm run check` 与 31 项定向测试（含 Chromium 浏览器测试）通过，补齐了 `test/shared-web.test.ts` 的两节格式保存用例。
- VPS 隔离临时目录使用生产模型 `opencode-go/deepseek-v4.1-flash` 运行 `scripts/memory-eval.ts` 共 3 轮（18 场景/轮）：通过 `18/18`、`17/18`、`16/18`（均值 `17.0/18`），应记召回 `10/10`、`9/10`、`9/10`（均值 `93.3%`），禁写检查 `0/42` 违规，无重复 `3/3`。未向生产会话或正式记忆写入验收数据。
- 切换前与停服后均核对 `assistant`（6 个队列）和 `lxy`（1 个队列）空闲。停服备份位于 `/var/backups/personal-assistant/memory-entry-kinds-20261125T051517Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz` 与已校验的 `state.sha256`，排除 `pi/` 和 `web-auth.db*`）。
- 上线后 3 个服务均正常监听本机套接字，`/var/lib/personal-assistant/MEMORY.md` 已自动迁移为「用户陈述 / 推测」两节；公网 `/`、`/memory`、`/goals` 跳转登录（`303`），`/login` 返回 `200`，匿名 `/api/memory`、`/api/goals`、`/api/main` 与 `/memory.js` 返回 `401`。
- 如需回退，等两账号队列均空闲，停掉 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261124-isolated-accounts-01` 后重启。若需还原迁移前的旧格式 `MEMORY.md` 与 `memory.db`，请从升级前同批备份恢复且不要混配两批状态文件。

## 21. 目标与长期记忆管理页 React 重构上线

- 2026-11-25（北京时间）发布 `/opt/personal-assistant/releases/20261125-management-ui-react-01`，上一版 `/opt/personal-assistant/releases/20261125-memory-entry-kinds-01` 保留。管理页 `/goals` 与 `/memory` 改为本地 React + Vite 构建的静态产物（`web/main-chat/dist/`），后端仅新增目标参考资料删除接口（`POST /api/goals/:id/materials/delete`）；VPS 不安装构建依赖，未改动 systemd、Nginx、登录或聊天页。
- 本地 `npm run build:web`、`npm run check`（Biome + 后端与前端 TypeScript 检查）以及 32 项测试（含 375px 与 1280px Chromium 端到端用例、0 控制台错误）全部通过。
- 切换前与停服后确认两账号队列空闲，停服备份位于 `/var/backups/personal-assistant/management-ui-react-20261125T073724Z/`（双账号归档与 `state.sha256` 已校验，排除 `pi/` 和 `web-auth.db*`）。
- 上线后 3 个服务均为 `active`；公网 `/`、`/goals`、`/memory` 跳转登录（`303`），`/login` 返回 `200`，匿名 `/api/goals`、`/api/memory` 与构建产物 `/assets/*.js` 返回 `401`。
- 如需回退，等两账号队列空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261125-memory-entry-kinds-01` 后重启，不覆盖数据目录。

## 22. 主聊天页 React 重构与全站统一上线

- 2026-11-25（北京时间）发布 `/opt/personal-assistant/releases/20261125-chat-ui-react-01`，上一版 `/opt/personal-assistant/releases/20261125-management-ui-react-01` 保留。`/` 主聊天页迁入与 `/goals`、`/memory` 共用的 React + Vite 多页前端工程，后端接口零改动，移除了旧新古典装饰及已废弃的手写静态源码与旧路由（保留 `login.html`、`login.css`、`web-session.js` 和 `dist/`）。
- 本地 `npm run build:web`、`npm run check`（Biome + 前后端 TypeScript 检查）以及全套 70 项测试（`main-thread`、`reply-markdown`、`goal`、`memory`、`shared-web`、`web-auth`，含 375px / 390px / 1280px Chromium 端到端用例，0 失败、0 跳过、0 控制台错误）全部通过。
- 切换前与停服后均确认双账号队列空闲；停服备份位于 `/var/backups/personal-assistant/chat-ui-react-20261125T110023Z/`（双账号归档与 `state.sha256` 已校验，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 3 个服务均为 `active`；公网 `/`、`/goals`、`/memory` 返回 `303` 跳登录，`/login` 返回 `200`，匿名 API 与 `/assets/index-*.js` 返回 `401`。
- 如需回退，等两账号队列空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261125-management-ui-react-01` 后重启，不覆盖数据目录。

## 23. 核心稳定性、前缀缓存与失败恢复上线

- 2026-11-25（北京时间）发布 `/opt/personal-assistant/releases/20261125-core-reliability-01`，上一版 `/opt/personal-assistant/releases/20261125-chat-ui-react-01` 保留。本版一次性交付 [ADR 0020](adr/0020-ephemeral-turn-context.md)–[0022](adr/0022-failure-diagnostics-and-manual-resend.md) 的三项核心优化：动态上下文临时附着与记忆短句柄、对话历史分页（30 条 / 128 KB 窗口、SSE 写缓冲 1 MB）与旁聊按需加载及空闲回收（空闲 10 分钟或最多 3 个常驻旁聊）、失败脱敏诊断与手动重新发送（含附件原件独立克隆）。未修改依赖、systemd 单元、Nginx、登录、模型选择或搜索配置；`requests` 表增量追加可空 `error_code` 与 `error_summary` 列。
- 本地 `npm run build:web`、`npm run check` 以及 90 项回归测试（含 66 项 `main-thread`/`memory`/`goal`/`attachment-store` 含 Chrome 实机端到端用例，以及 24 项 `shared-web`/`web-auth`/`web-search`/`workspace-tools`/`reply-markdown` 用例）全部通过，0 失败。
- 切换前与停服后均确认 `assistant`（7 个队列）与 `lxy`（1 个队列）全部空闲；停服备份位于 `/var/backups/personal-assistant/core-reliability-20261125T125704Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 `personal-assistant.service`、`personal-assistant-lxy.service` 与 `assistant-web.service` 均为 `active`，各按对应非 root 账号运行；主会话本机套接字快照返回分页结构且历史完整（`assistant` 24 条、`lxy` 1 条），6 个旁聊中空闲旁聊未在启动时全量加载；公网 `/`、`/goals`、`/memory` 返回 `303` 跳登录，`/login` 返回 `200`，匿名 `/api/main`、`/api/memory`、`/api/goals`、`/assets/index-k1izG6Ff.js` 及 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261125-chat-ui-react-01` 后重启（新增列为可空字段，不覆盖数据目录）。

## 24. Web 界面打磨与前端模块化上线

- 2026-11-25（北京时间）发布 `/opt/personal-assistant/releases/20261125-web-polish-01`，上一版 `/opt/personal-assistant/releases/20261125-core-reliability-01` 保留。本版修复失败横幅未定义 `--danger` 样式变量，将 `/login` 统一至全站白蓝设计体系，新增跟随系统/浅色/深色外观切换、当前旁聊持久化、剪贴板粘贴截图与工作区拖拽上传、输入框高度自适应兜底、SSE 工具执行状态与侧栏并发「回复中」标签、代码块语言标签、长期记忆一键确认推测（`POST /api/memory/confirm`）及目标训练记录编辑与删除（`POST /api/goals/workouts/:id/edit`、`/delete`），并将主聊天前端拆分为独立模块。`side_threads` 表增量追加默认值为 `0` 的 `updated_at` 列以支持活跃排序；未修改依赖、systemd 单元、Nginx、登录凭据、模型选择或搜索配置。
- 本地 `npm run build:web`、`npm run check` 及 79 项后端与 Chromium 端到端回归测试（`reply-markdown`、`web-auth`、`shared-web`、`memory`、`goal`、`main-thread`）全部通过，0 失败、0 跳过、0 控制台错误。
- 切换前与停服后均确认 `assistant`（7 个队列）与 `lxy`（1 个队列）全部空闲；停服备份位于 `/var/backups/personal-assistant/web-polish-20261125T133203Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 `personal-assistant.service`、`personal-assistant-lxy.service` 与 `assistant-web.service` 均为 `active` 且按各自非 root 账号运行，近 2 分钟无错误日志；本机套接字确认会话数量与主会话历史完整（`assistant` 7 个会话 / 主会话 25 条，`lxy` 1 个会话 / 主会话 1 条）；公网 `/`、`/goals`、`/memory` 返回 `303` 跳登录，`/login` 与 `/login.css` 返回 `200`（已生效新版白蓝登录样式），匿名 `/api/main`、`/api/memory`、`/api/memory/confirm`、`/api/goals`、`/assets/index-BVn07_bO.js` 及 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261125-core-reliability-01` 后重启（新增 `updated_at` 列不影响旧版读取，不覆盖数据目录）。

## 25. 输入框聚焦框与移动端侧栏兼容修复上线

- 2026-11-25（北京时间）发布 `/opt/personal-assistant/releases/20261125-web-polish-02`，上一版 `/opt/personal-assistant/releases/20261125-web-polish-01` 保留。本版仅更新前端构建产物与样式：移除 `#message` 聚焦时的内部直角蓝框（由外层圆角 `#composer:focus-within` 统一呈现聚焦环）；将 [chat.css](../web/app/chat/chat.css) 的 `@media (width < 760px)` 改为经典 `@media (max-width: 759px)`，在 [vite.config.ts](../vite.config.ts) 设定 `build.cssTarget: ["chrome87", "safari14", "firefox78"]` 禁止打包输出 Media Queries Level 4 范围语法，并为 `.chat-shell[data-drawer="true"]` 增加 JS 状态双保险浮层抽屉样式，防止国产 Android 浏览器内核打开侧栏时挤压右侧聊天区与输入框。后端、数据格式、依赖、systemd 与 Nginx 均未改动。
- 本地 `npm run build:web`、`npm run check`（0 错误 0 警告）、构建产物零范围媒体查询核查以及 4 项手机/桌面 Chromium 回归用例全部通过。
- 切换前与停服后均确认 `assistant`（7 个队列）与 `lxy`（1 个队列）全部空闲；停服备份位于 `/var/backups/personal-assistant/web-polish-02-20261125T143626Z/`（双账号归档、`previous-release` 与 `state.sha256` 均已校验，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 3 个服务均为 `active` 且无错误日志；公网 `/`、`/goals`、`/memory` 返回 `303` 跳登录，`/login` 返回 `200`，匿名 `/api/main` 与新版静态资源 `/assets/index-7HrZ0oft.js`、`/assets/index-BlaH8m49.css` 返回 `401`。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261125-web-polish-01` 后重启，不覆盖数据目录。

## 26. 共享入口搜索授权修复上线

- 2026-11-26 发布 `/opt/personal-assistant/releases/20261126-search-auth-fix-01`，上一版 `/opt/personal-assistant/releases/20261125-web-polish-02` 保留。仅修改后端 HTTP 搜索授权传递、服务入口及对应回归测试；未修改前端、依赖、数据格式、systemd、Nginx、模型或 AnySearch 配置。
- 根因是共享入口在公共进程完成认证后经 Unix Socket 转发，账号后端没有 Cookie 会话，导致消息和重新发送均未取得 `searchGrant`；搜索工具虽注册，但在派发 AnySearch 请求前返回未授权。修复为仅对由 `ASSISTANT_BACKEND_SOCKET` 启用的受保护私有后端显式信任共享入口认证，原有 Cookie 会话校验及无认证模式不变。
- 新增共享入口 → Unix Socket → 主会话/旁聊 → AnySearch 的真实链路回归测试，修复前复现失败，修复后通过。本地 `npm run check` 通过；完整 `npm test` 共 155 项，154 项通过、0 失败，既有 Bubblewrap 工作区测试因本机为 macOS 跳过 1 项。
- 切换前后双账号全部队列均为空闲；停服备份位于 `/var/backups/personal-assistant/search-auth-fix-20261125T160051Z/`，包含双账号状态归档、`previous-release` 和已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`。
- 上线后 3 个服务均为 `active`，双账号本机快照返回 `200`；公网 `/`、`/goals`、`/memory` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/goals`、`/api/memory` 返回 `401`。用户随后完成生产搜索验收并确认通过，服务日志观察到 3 次 `web` 调用均为 `error: null`；验收消息由用户发送，不记录查询词或聊天正文。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261125-web-polish-02` 后重启，不覆盖数据目录；回退会重新引入共享入口下搜索未授权的问题。

## 27. 目标管理条目与独立详情上线

- 2026-11-26 发布 `/opt/personal-assistant/releases/20261126-goals-management-01`，上一版 `/opt/personal-assistant/releases/20261126-search-auth-fix-01` 保留。按已确认 Demo 将 `/goals` 改为目标与追踪项条目列表及独立详情页，移除页面新建目标、追踪项入口（创建仍通过对话工具），保留关联、资料、训练记录、统计口径和暂停管理；新增 `POST /api/goals/:id/edit` 修改已有目标名称与领域，无数据库迁移。同步保留上一版的共享入口搜索授权修复，设计决策记录为 [ADR 0023](adr/0023-goal-list-and-detail-management.md)。
- 本地 `npm run check`、`npm run build:web` 通过；完整 `npm test` 共 156 项，155 项通过、0 失败，既有 Bubblewrap 工作区测试因本机为 macOS 跳过 1 项。列表、目标详情和追踪详情在 1440、768、390px 下均为 0 FAIL / 0 WARN；12 项目标测试含对话创建、目标编辑、关联、周切换、暂停及训练记录浏览器操作。
- 切换前与停服后均确认 `assistant`（7 个队列）与 `lxy`（1 个队列）全部空闲；停服备份位于 `/var/backups/personal-assistant/goals-management-20261125T163407Z/`（双账号归档、`previous-release` 与 `state.sha256` 均已校验，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 3 个服务均为 `active`，双账号本机快照正常且队列空闲；公网 `/`、`/goals`、`/memory` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/goals`、`/api/memory`、新版 `/assets/goals-CGRXsi_2.js` 与 `/pi/auth.json` 均返回 `401`。本机对不存在目标调用编辑路由返回 `404`，未向生产会话、目标或训练记录写入测试数据；近 3 分钟无错误日志。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261126-search-auth-fix-01` 后重启，不覆盖数据目录。回退会移除新版目标管理界面及目标编辑接口，但保留共享入口搜索授权修复。

## 28. 聊天输入框移动端换行兼容修复上线

- 2026-11-26 发布 `/opt/personal-assistant/releases/20261126-composer-has-fix-01`，上一版 `/opt/personal-assistant/releases/20261126-goals-management-01` 保留。针对部分低版本移动浏览器内核不支持 CSS `:has()` 导致回复态下操作区与输入框同行挤压的问题，在 [Composer.tsx](../web/app/chat/Composer.tsx) 与 [MessageList.tsx](../web/app/chat/MessageList.tsx) 改用显式 `data-stacked="true"` 与 `data-empty="true"` 属性控制布局，并移除 [chat.css](../web/app/chat/chat.css) 中全部 3 处 `:has()` 选择器。后端、依赖、数据格式、systemd、Nginx、登录及模型配置均未改动。
- 本地 `npm run build:web`、`npm run check`（122 个文件无警告）及完整 `npm test`（157 项中 156 项通过、0 项失败、macOS 环境预期跳过 Bubblewrap 用例 1 项，含新增 `390x844` 窄屏回复态输入框几何回归用例）全部通过。
- 切换前与停服后均确认 `assistant`（7 个队列）与 `lxy`（1 个队列）全部空闲（`busy = 0`）；停服备份位于 `/var/backups/personal-assistant/composer-has-fix-20261126T010955Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 `personal-assistant.service`、`personal-assistant-lxy.service` 与 `assistant-web.service` 均为 `active` 且按各自非 root 账号运行，近 2 分钟无错误日志；本机套接字 `/api/main` 返回 `200`（`assistant` 首页窗口 30 条 / `hasMore: true`，`lxy` 1 条 / `hasMore: false`），页面引用新版 `index-CZkic3wn.js` 与 `index-DBmVN-Q3.css`（`0` 处 `:has(`）；公网 HTTPS `/`、`/goals`、`/memory` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/goals`、`/api/memory`、`/assets/index-CZkic3wn.js`、`/assets/index-DBmVN-Q3.css` 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261126-goals-management-01` 后重启，不覆盖数据目录。

## 29. Web 统一单页壳与全局导航侧边栏上线

- 2026-11-26 发布 `/opt/personal-assistant/releases/20261126-unified-spa-sidebar-01`，上一版 `/opt/personal-assistant/releases/20261126-composer-has-fix-01` 保留。将 `/`、`/goals`、`/memory` 合并为单一 React SPA 入口（`/login` 保持服务端直出无 JS），由 [App.tsx](../web/app/App.tsx) 与 [Sidebar.tsx](../web/app/chat/Sidebar.tsx) 提供全站统一侧边栏与极简顶栏，设计决策记录为 [ADR 0025](adr/0025-unified-spa-shell-and-navigation-sidebar.md)。全端默认收起侧边栏，桌面端展开左侧停靠、移动端浮层抽屉，点击切换界面或会话后全端自动收起；切往目标或长期记忆页时聊天视图后台保活，长期记忆原文未保存草稿由确认弹窗拦截 SPA 切页。后端仅调整 [web.ts](../src/main-thread/web.ts) 将 `/goals` 与 `/memory` 指向统一入口 `dist/index.html`，依赖、数据格式、systemd、Nginx、登录及模型配置均未改动。
- 本地 `npm run build:web`、`npm run check`（118 个文件无警告）及完整 `npm test`（158 项中 157 项通过、0 项失败、macOS 环境预期跳过 Bubblewrap 用例 1 项，含新增桌面端默认收起、跨页切换、聊天保活、记忆草稿拦截、目标页新建旁聊及深链接端到端回归用例）全部通过。
- 切换前与停服后均确认 `assistant`（7 个队列）与 `lxy`（1 个队列）全部空闲（`busy = 0`）；停服备份位于 `/var/backups/personal-assistant/unified-spa-sidebar-20261126T021032Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 `personal-assistant.service`、`personal-assistant-lxy.service` 与 `assistant-web.service` 均为 `active` 且按各自非 root 账号运行，近 2 分钟无错误日志；本机套接字 `/api/main` 返回 `200`（`assistant` 首页窗口 30 条 / `hasMore: true`，`lxy` 1 条 / `hasMore: false`），`/`、`/goals`、`/memory` 均返回新版 SPA 入口并引用 `index-DotI-eup.js` 与 `index-CZZutBTD.css`；公网 HTTPS `/`、`/goals`、`/memory` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/goals`、`/api/memory`、`/assets/index-DotI-eup.js`、`/assets/index-CZZutBTD.css` 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261126-composer-has-fix-01` 后重启，不覆盖数据目录。

## 30. 管理后台与跨用户模型策略分发上线

- 2026-11-26 发布 `/opt/personal-assistant/releases/20261126-admin-console-01`，上一版 `/opt/personal-assistant/releases/20261126-unified-spa-sidebar-01` 保留。新增仅允许 `assistant` 进入的 `/admin` 管理后台与 `/api/admin/*` 控制平面（[admin-http.ts](../src/main-thread/admin-http.ts)、[admin-model-store.ts](../src/main-thread/admin-model-store.ts)、[model-policy.ts](../src/main-thread/model-policy.ts)、[AdminApp.tsx](../web/app/admin/AdminApp.tsx)），以及聊天页输入框底部的「模型与思考强度」合并选择器（[Composer.tsx](../web/app/chat/Composer.tsx)），设计决策记录为 [ADR 0024](adr/0024-admin-console-and-model-management.md)。未改动依赖、systemd 单元、Nginx 配置或登录表单页。
- 本地 `npm run build:web`、`npm run check`（125 个文件无警告）及完整 `CHROMIUM_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" npm test`（161 项中 160 项通过、0 项失败、macOS 环境预期跳过 Bubblewrap 用例 1 项，含新增 [admin-console.test.ts](../test/admin-console.test.ts) 3 组端到端与浏览器用例）全部通过。
- 切换前与停服后均确认 `assistant`（7 个队列）与 `lxy`（1 个队列）全部空闲（`busy = 0`）；停服备份位于 `/var/backups/personal-assistant/admin-console-20261126T023109Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 `personal-assistant.service`、`personal-assistant-lxy.service` 与 `assistant-web.service` 均为 `active` 且按各自非 root 账号运行，近 2 分钟无错误日志，VPS 可用内存约 587 MiB、未使用 Swap。`assistant-web` 启动自动完成首次冷启动引导，生成 `/var/lib/assistant-web/admin.db`（`0600`，`assistant-web`）并向两账号后端热下发 `/var/lib/personal-assistant/model-policy.json` 与 `/var/lib/personal-assistant-lxy/model-policy.json`（均为 `0600`）。本机套接字 `/api/main` 与 `/api/models` 均返回 `200`（`effectiveModelKey` 为 `opencode-go/deepseek-v4.1-flash`、`effectiveThinkingLevel` 为 `low`、`assistant` 首页窗口 30 条 / `hasMore: true`、`lxy` 1 条 / `hasMore: false`，无密钥或接口地址泄露）；公网 HTTPS `/`、`/goals`、`/memory`、`/admin` 均返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/models`、`/api/session`、`/api/admin/overview`、`/api/goals`、`/api/memory`、`/assets/index-C70AlUqz.js`、`/assets/index-BAquzAZQ.css` 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261126-unified-spa-sidebar-01` 后重启，不覆盖用户数据目录。

## 31. 聊天页进入与切回自动定位最新回复修复上线

- 2026-11-26 发布 `/opt/personal-assistant/releases/20261126-chat-scroll-fix-01`，上一版 `/opt/personal-assistant/releases/20261126-admin-console-01` 保留。修复进入 `/` 或从 `/goals`、`/memory`、`/admin` 切回聊天页时未能稳定定位到最新助理回复底部的问题：[MarkdownBlock.tsx](../web/app/chat/MarkdownBlock.tsx) 改用 `useLayoutEffect` 同步渲染回复 DOM，[ChatApp.tsx](../web/app/chat/ChatApp.tsx) 与 [MessageList.tsx](../web/app/chat/MessageList.tsx) 通过 `useLayoutEffect` 与 `ResizeObserver` 统一在布局提交及异步图片尺寸变化后保持滚底（保留手动上翻与加载更早消息的位置）。未改动后端、依赖、systemd、Nginx、登录或模型配置。
- 本地 `npm run build:web`、`npm run check`（125 个文件无警告）及完整 `CHROMIUM_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" npm test`（162 项中 161 项通过、0 项失败、macOS 环境预期跳过 Bubblewrap 用例 1 项，含新增 [main-thread.test.ts](../test/main-thread.test.ts) 长 Markdown 进页与切页滚底回归用例）全部通过。
- 切换前与停服后均确认 `assistant`（7 个队列）与 `lxy`（1 个队列）全部空闲（`busy = 0`）；停服备份位于 `/var/backups/personal-assistant/chat-scroll-fix-20261126T032722Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 `personal-assistant.service`、`personal-assistant-lxy.service` 与 `assistant-web.service` 均为 `active`，近 2 分钟无错误日志，VPS 可用内存约 564 MiB、未使用 Swap。本机套接字 `primary /api/main`、`lxy /api/main` 与 `public /login` 均返回 `200`，首页引用 `index-EHQXmVVv.js` 与 `index-BAquzAZQ.css`；公网 HTTPS `/`、`/goals`、`/memory`、`/admin` 均返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/assets/index-EHQXmVVv.js`、`/assets/index-BAquzAZQ.css` 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261126-admin-console-01` 后重启，不覆盖用户数据目录。

## 32. 悬浮顶栏改造上线

- 2026-11-26 发布 `/opt/personal-assistant/releases/20261126-floating-topbar-01`，上一版 `/opt/personal-assistant/releases/20261126-chat-scroll-fix-01` 保留。移除聊天、目标、记忆、管理四个视图的通栏 `.chat-topbar`，在 [App.tsx](../web/app/App.tsx) 与 [chat.css](../web/app/chat/chat.css) 中改为 Ant Design `FloatButton` 风格悬浮布局：左上角保留圆形「侧栏展开按钮」（`#thread-menu`）与圆角方形「旁聊/页面标题」（`<h1>`），聊天页右上角保留圆形「连接状态显示」（`#connection`，右上角状态圆点徽标 + 悬停文字提示），并为消息区与子页面顶部增加安全区留白避让。未改动后端、依赖、systemd、Nginx、登录或模型配置。
- 在基于 `HEAD`（`2509cdb`）的隔离构建目录合入上述 2 个前端文件后，执行 `npm run build:web` 与 `npm run check`（125 个文件零警告）通过；本地测试中 `test/web-auth.test.ts`、`test/shared-web.test.ts`、`test/goal.test.ts`、`test/admin-console.test.ts` 共 25 项（含 Chromium 浏览器端到端用例）全部通过，先前的 `test/main-thread.test.ts` 与 `test/memory.test.ts` 也已通过。
- 切换前与停服后均确认 `assistant` 与 `lxy` 队列全部空闲（`busy = 0`）；停服备份位于 `/var/backups/personal-assistant/floating-topbar-20261126T033118Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 `personal-assistant.service`、`personal-assistant-lxy.service` 与 `assistant-web.service` 均为 `active`，近 3 分钟无错误日志，VPS 可用内存约 693 MiB、未使用 Swap。本机套接字 `primary /api/main`、`lxy /api/main` 与 `public /login` 均返回 `200`，首页引用 `index-CSSD5Ocw.js` 与 `index-CHj0nHVt.css`；公网 HTTPS `/`、`/goals`、`/memory`、`/admin` 均返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/assets/index-CSSD5Ocw.js`、`/assets/index-CHj0nHVt.css` 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261126-chat-scroll-fix-01` 后重启，不覆盖用户数据目录。

## 33. 当前消息附件直传模型修复上线

- 2026-11-26 发布 `/opt/personal-assistant/releases/20261126-attachment-direct-01`，上一版 `/opt/personal-assistant/releases/20261126-floating-topbar-01` 保留。修复随图提问（如「第22题第三问怎么做」）或未显式带出指代词/句首动词时被服务端 `selectAttachments(..., "current")` 拦截回复「附件已保存，未读取」的问题：在 [main-thread.ts](../src/main-thread/main-thread.ts) 中移除当前消息附件的服务端拦截，除保留 `isAttachmentSupplement` 衔接既有的待补充训练任务外，其余附带附件的请求全部直接通过 `#promptWithAttachments` 送入模型自行判断处理；无当前附件的历史回溯仍沿用 `selectAttachments`。同步更新 [side-thread-process.ts](../test/fixtures/side-thread-process.ts) 与 [main-thread.test.ts](../test/main-thread.test.ts)（含 `第22题第三问怎么做` 回归用例）。未改动前端、依赖、systemd、Nginx、登录或模型配置。
- 在基于 `HEAD`（`966f4b6`）的隔离工作树合入上述改动后，`npm run check`（125 个文件零警告）与 `CHROMIUM_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" node --test test/main-thread.test.ts`（39/39 通过、0 失败）全部通过。
- 切换前与停服后均确认 `assistant` 与 `lxy` 队列全部空闲（`busy = 0`）；停服备份位于 `/var/backups/personal-assistant/attachment-direct-20261126T041118Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 `personal-assistant.service`、`personal-assistant-lxy.service` 与 `assistant-web.service` 均为 `active`，近 2 分钟无错误日志，VPS 可用内存约 588 MiB、未使用 Swap。本机套接字 `primary /api/main`、`lxy /api/main` 与 `public /login` 均返回 `200`；公网 HTTPS `/`、`/goals`、`/memory`、`/admin` 均返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/assets/index-CSSD5Ocw.js` 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261126-floating-topbar-01` 后重启，不覆盖用户数据目录。

## 34. 助理产出文件（PDF / HTML / Markdown）与 Typst 渲染上线

- 2026-11-26 发布 `/opt/personal-assistant/releases/20261126-output-files-01`，上一版 `/opt/personal-assistant/releases/20261126-attachment-direct-01` 保留。依据 [ADR 0026](./adr/0026-assistant-output-files.md) 与 [GLOSSARY.md](./GLOSSARY.md) 新增独立「产出文件（Output File）」能力，覆盖 [output-formats.ts](../src/main-thread/output-formats.ts)、[output-store.ts](../src/main-thread/output-store.ts)、[output-typst.ts](../src/main-thread/output-typst.ts)、[output-tool.ts](../src/main-thread/output-tool.ts) 及 [request-store.ts](../src/main-thread/request-store.ts)、[main-thread.ts](../src/main-thread/main-thread.ts)、[thread-directory.ts](../src/main-thread/thread-directory.ts)、[pi-session.ts](../src/main-thread/pi-session.ts)、[http.ts](../src/main-thread/http.ts)、[web.ts](../src/main-thread/web.ts) 和前端 [types.ts](../web/app/chat/types.ts)、[api.ts](../web/app/chat/api.ts)、[MessageList.tsx](../web/app/chat/MessageList.tsx)、[ChatDialogs.tsx](../web/app/chat/ChatDialogs.tsx)、[ChatApp.tsx](../web/app/chat/ChatApp.tsx)、[chat.css](../web/app/chat/chat.css)。
- VPS 新增静态二进制 `/usr/local/bin/typst`（`typst 0.15.1`），复用既有系统开源中文字体 `/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc`，并在 `/etc/systemd/system/personal-assistant.service.d/35-output-files.conf` 与 `/etc/systemd/system/personal-assistant-lxy.service.d/35-output-files.conf` 配置 `ASSISTANT_TYPST_BIN=/usr/local/bin/typst` 与 `ASSISTANT_TYPST_FONT_DIR=/usr/share/fonts/truetype/wqy`；未改动依赖、Nginx、登录或模型策略配置。
- 本地执行 `npm run build:web`、`npm run check`（130 个文件零警告）与 `CHROMIUM_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" node --test test/output-files.test.ts`（6 项通过、0 失败、1 项因本机未装 `typst` 条件跳过；稍早基于全量 169 项回归测试 167 通过、0 失败、2 项预期跳过）。VPS 上已直接验证 `/usr/local/bin/typst` 编译中文文档生成合法 `%PDF-1.7` 文件（8.2K）。
- 切换前与停服后均确认 `assistant` 与 `lxy` 队列全部空闲；停服一致备份位于 `/var/backups/personal-assistant/output-files-20261126T042223Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 `personal-assistant.service`、`personal-assistant-lxy.service` 与 `assistant-web.service` 均为 `active`，VPS 可用内存约 701 MiB、未使用 Swap。本机套接字 `primary /api/main`、`lxy /api/main` 与 `public /login` 均返回 `200`；公网 HTTPS `/`、`/goals`、`/memory`、`/admin` 均返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/main/outputs/nonexistent`、`/assets/index-BTTX5Smu.js` 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261126-attachment-direct-01`（若需同时撤回 Typst 环境变量可移除两处 `35-output-files.conf` 并 `systemctl daemon-reload`）后重启，不覆盖用户数据目录。

## 35. 回复底部操作与模型、用时元信息上线

- 2026-11-26 发布 `/opt/personal-assistant/releases/20261126-reply-metadata-01`，上一版 `/opt/personal-assistant/releases/20261126-output-files-01` 保留。按已确认 HTML Demo 将每条已完成回复的「复制回复」从头部右侧移至回复底部，缩小按钮并使用与页面背景一致的 `var(--paper)`；底部右侧依次显示当次实际使用的模型名称和回复用时，不显示思考强度。代码块复制按钮保留原有样式。用时从开始实际处理计算，不包含排队时间；模型名称与用时随请求持久化，刷新、重启或后续切换默认模型均不改变历史记录。旧回复没有元数据时仅显示复制按钮。
- `requests` 表在各自会话首次打开时增量追加可空 `duration_ms` 与 `model_name` 列，继续保持空闲旁聊懒加载。本地 `npm run check`、`npm run build:web` 通过；全部测试文件合计 169 项，167 项通过、2 项预期跳过（本机未安装 Typst 与 macOS Bubblewrap），其中 47 项在完整套件出现时序挂起后单独复跑全部通过。新增模型和用时重启持久化、底部位置、显示顺序、格式化及代码块样式回归检查。
- 切换前与停服后均确认 `assistant`（7 个队列）与 `lxy`（2 个队列）全部空闲（`busy = 0`）；停服一致备份位于 `/var/backups/personal-assistant/reply-metadata-20261126T052257Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 `assistant-web.service`、`personal-assistant.service` 与 `personal-assistant-lxy.service` 均为 `active` 且按各自非 root 账号运行，近 5 分钟无错误日志，VPS 可用内存约 598 MiB、未使用 Swap。本机 `primary /api/main`、`lxy /api/main` 与 `public /login` 均返回 `200`；主账号、次账号及一个按需打开旁聊的队列迁移检查通过，隔离临时目录的模型和用时重启持久化探针通过。首页引用 `index-B9dliq32.js` 与 `index-DfrIIMAN.css`；公网 `/`、`/goals`、`/memory`、`/admin` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/models`、`/assets/index-B9dliq32.js` 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261126-output-files-01` 后重启，不覆盖用户数据目录。新增列可空且旧版忽略这些列，无需还原数据库。

## 36. 侧栏会话操作行内化上线

- 2026-11-26 发布 `/opt/personal-assistant/releases/20261126-thread-row-actions-01`，上一版 `/opt/personal-assistant/releases/20261126-reply-metadata-01` 保留。按已确认 HTML Demo 将「延续到旁聊」「改名」「归档」从会话列表下方的公共操作区移入每条会话行右侧：当前会话始终显示，其他会话在悬停、键盘聚焦或选中后显示，主会话仅显示「延续到旁聊」；目标、长期记忆和管理后台仍隐藏这些会话专属操作。
- [App.tsx](../web/app/App.tsx)、[Sidebar.tsx](../web/app/chat/Sidebar.tsx)、[ChatApp.tsx](../web/app/chat/ChatApp.tsx) 与 [chat.css](../web/app/chat/chat.css) 同步调整：对未选中会话执行改名或延续时先切换到目标会话，归档则直接归档目标会话而不打断当前会话。未修改后端、依赖、数据格式、systemd、Nginx、登录或模型配置。
- 本地 `npm run check` 与 `npm run build:web` 通过；主会话、回复渲染和管理后台相关回归 44 项全部通过，包含新增的未选中会话操作目标、行内按钮几何、管理页隐藏及移动端切换用例。
- 切换前与停服后均确认 `assistant`（7 个队列）与 `lxy`（2 个队列）全部空闲（`busy = 0`）；停服一致备份位于 `/var/backups/personal-assistant/thread-row-actions-20261126T061613Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 `assistant-web.service`、`personal-assistant.service` 与 `personal-assistant-lxy.service` 均为 `active` 且按各自非 root 账号运行，近 5 分钟无错误日志，VPS 可用内存约 600 MiB、未使用 Swap。本机 `primary /api/main`、`lxy /api/main` 与 `public /login` 均返回 `200`；首页引用包含行内操作样式与逻辑的 `index-CVqnsIlk.js` 与 `index-BPdZuqSd.css`。公网 `/`、`/goals`、`/memory`、`/admin` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/models`、新版 JS/CSS 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261126-reply-metadata-01` 后重启，不覆盖用户数据目录；本版无数据迁移或配置变更。

## 37. 搜索权限放宽、公开文件下载与沙箱上限上线

- 2026-11-26 发布 `/opt/personal-assistant/releases/20261126-tool-access-widening-01`，上一版 `/opt/personal-assistant/releases/20261126-thread-row-actions-01` 保留。按 [ADR 0027](adr/0027-search-access-scope-and-budget.md) 取消搜索对带附件消息、附件回读与跨会话查阅（含纯文本查阅独立会话）的封锁，预算上调为每条消息 6 条查询 / 4 页正文 / 1 次垂类目录，失败锁存仅限鉴权、额度与限流，新增「不掌握或不确定的外部事实先搜索再回答」引导及附件/跨会话公开关键词提示；按 [ADR 0028](adr/0028-public-file-download-and-sandbox-limits.md) 新增 `fetch_url` 公开文件下载工具（宿主直连、DNS 全地址公网校验、连接固定已校验地址、重定向逐跳校验、20MB 截断、每消息 2 次、30 秒），沙箱 `bash` 超时 120 秒、单文件上限 64MB。原计划的 512MB 地址空间上限经 VPS 实测会使 V8 在启动时 OOM，已取消并记录于 ADR 0028。未改动前端、依赖、systemd、Nginx、登录或模型配置。
- 本地 `npm run check`（133 个文件零警告）与完整 `CHROMIUM_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" npm test`（181 项中 178 项通过、0 项失败、3 项 macOS 环境预期跳过）通过；新增 [search-scope.test.ts](../test/search-scope.test.ts)（5 个附件与跨会话搜索场景）、[fetch-url.test.ts](../test/fetch-url.test.ts)（5 项）与沙箱上限用例，按新预算与失败语义更新 [web-search.test.ts](../test/web-search.test.ts)。
- 切换前与停服后均确认 `assistant` 与 `lxy` 队列全部空闲（`busy = 0`）；停服一致备份位于 `/var/backups/personal-assistant/tool-access-widening-20261126T062602Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线前在 VPS 用新 release 直接调用 `workspaceTools` 的 `bash` 探针返回 `probe-ok`，确认沙箱在新上限下可用；同环境 `prlimit --as=512MB` 的 Node 启动测试在 `SegmentedTable::InitializeTable` 处 OOM，据此取消该上限，保留 fsize、nproc 与 bash 超时调整。
- 上线后 `assistant-web.service`、`personal-assistant.service`、`personal-assistant-lxy.service` 均为 `active` 且按各自非 root 账号运行，近 3 分钟无错误日志，VPS 可用内存约 585 MiB。本机 `primary /api/main`、`lxy /api/main` 与 `public /login` 均返回 `200`；公网 `/`、`/goals`、`/memory`、`/admin` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/models`、`/assets/index-CVqnsIlk.js`、`/assets/index-BPdZuqSd.css` 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261126-thread-row-actions-01` 后重启，不覆盖用户数据目录；本版无数据迁移或配置变更。

## 38. 排队消息卡片插入与统一复制按钮上线

- 2026-11-26 发布 `/opt/personal-assistant/releases/20261126-queued-insert-copy-01`，上一版 `/opt/personal-assistant/releases/20261126-tool-access-widening-01` 保留。回复进行中发送消息改为默认直接排队，移除输入框中的「插入当前回复」按钮；所有含文本的用户消息与已插入气泡下方右端新增「图标 + 复制」按钮，纯文本排队消息在当前回复可接受 steering 时于复制左侧并排显示「插入」按钮，助理回复左下角复制按钮同步复用同一套图标与样式。已确认 Demo 保存在 `.scratch/queued-insert-copy-demo/index.html`。
- 后端 [request-store.ts](../src/main-thread/request-store.ts)、[main-thread.ts](../src/main-thread/main-thread.ts) 与 [http.ts](../src/main-thread/http.ts) 新增 `promoteQueuedToInsert` 与 `insertQueued`（`POST /api/.../insert` 扩展支持 `{ requestId, queuedRequestId }`，保留原有 `{ requestId, insertId, text }` 兼容性），在单个 SQLite 事务中原子移除排队行并写入 `insertions`（`insert_id = queuedRequestId` 实现天然幂等），同步广播 `request-removed` 与最新 `request` SSE 事件。未修改依赖、数据库表结构、systemd、Nginx、登录或模型配置。
- 本地 `npm run format`、`npm run build:web` 与 `npm run check`（Biome + 前后端 `tsc`）零警告通过；`test/main-thread.test.ts`、`test/reply-markdown.test.ts` 与 `test/web-search.test.ts`（含 Chromium 端到端回归，共 59 项）全部通过。
- 切换前与停服后均确认 `assistant`（7 个队列）与 `lxy`（2 个队列）全部空闲（`busy = 0`）；停服一致备份位于 `/var/backups/personal-assistant/queued-insert-copy-20261126T091305Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 `assistant-web.service`、`personal-assistant.service` 与 `personal-assistant-lxy.service` 均为 `active` 且按各自非 root 账号运行，近 3 分钟无错误日志，VPS 可用内存约 541 MiB、未使用 Swap。本机 `primary /api/main`、`lxy /api/main` 与 `public /login` 均返回 `200`；首页引用新版 `index-pkXWQtVd.js` 与 `index-B0_BGPqn.css`。公网 `/`、`/goals`、`/memory`、`/admin` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/models`、新版 JS/CSS 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261126-tool-access-widening-01` 后重启，不覆盖用户数据目录；本版无数据迁移或配置变更。

## 39. 输入框停止回复纯图标按钮与窄屏单行布局上线

- 2026-11-26 发布 `/opt/personal-assistant/releases/20261126-stop-icon-button-01`，上一版 `/opt/personal-assistant/releases/20261126-queued-insert-copy-01` 保留。修复回复进行中时「停止回复」带文字按钮在移动端窄屏下过宽、将发送按钮挤至第二排的问题。
- 前端 [Composer.tsx](../web/app/chat/Composer.tsx) 移除 `#stop` 内的文字标签，改为实心圆角方块纯图标并补充动态 `aria-label` 与 `title`（`停止回复` / `正在停止`）；[chat.css](../web/app/chat/chat.css) 将 `.stop` 统一为与 `.attachment-picker`、`.send` 一致的 `var(--touch)` 圆形按钮并保留浅底描边区分，同时将 `#composer > .actions` 设为单行不换行并允许 `.actions-left` 与模型选择器自适应收缩。未修改后端、依赖、数据格式、systemd、Nginx、登录或模型配置。
- 本地 `npm run format`、`npm run build:web` 与 `npm run check`（133 个文件零警告）通过；`CHROMIUM_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" node --test test/main-thread.test.ts`（41 项）全部通过，并在 [main-thread.test.ts](../test/main-thread.test.ts) 390px 窄屏用例中新增停止按钮无可见文本、`aria-label` 及与发送按钮同行同宽断言。
- 切换前与停服后均确认 `assistant`（7 个队列）与 `lxy`（2 个队列）全部空闲（`busy = 0`）；停服一致备份位于 `/var/backups/personal-assistant/stop-icon-button-20261126T092943Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 `assistant-web.service`、`personal-assistant.service` 与 `personal-assistant-lxy.service` 均为 `active`，近 3 分钟无错误日志，VPS 可用内存约 571 MiB、未使用 Swap。本机 `primary /api/main`、`lxy /api/main` 与 `public /login` 均返回 `200`；首页引用新版 `index-DhHGPERT.js` 与 `index-BJDpk2U2.css`。公网 `/`、`/goals`、`/memory`、`/admin` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/models`、新版 JS/CSS 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261126-queued-insert-copy-01` 后重启，不覆盖用户数据目录；本版无数据迁移或配置变更。

## 40. P1 能力缺口补齐上线（模型自主跨会话查阅、对话内忘记、通用目标追踪、公网 PDF 正文读取）

- 2026-11-26 发布 `/opt/personal-assistant/releases/20261126-p1-capabilities-01`，上一版 `/opt/personal-assistant/releases/20261126-stop-icon-button-01` 保留。依据 [ADR 0029](adr/0029-model-driven-thread-lookup-and-memory-forget.md)、[ADR 0030](adr/0030-generalized-goal-records-and-trackers.md)、[ADR 0031](adr/0031-read-public-pdf-pages.md) 与更新后的 [GLOSSARY.md](GLOSSARY.md) 落地四项 P1 能力：
  - **只读会话目录与跨会话查阅**：[history.ts](../src/main-thread/history.ts)、[thread-directory.ts](../src/main-thread/thread-directory.ts) 与 [http.ts](../src/main-thread/http.ts) 新增 `list_threads` 与串行预算受控的 `read_thread_history`（每消息最多查 2 个会话、每次最多 4 段片段，支持已归档旁聊，走临时上下文隔离，不进持久化 JSONL；不开放改名/归档/恢复工具）；移除纯文本跨会话入队前硬正则拦截，保留跨会话附件回读。
  - **对话内单条忘记长期记忆**：[memory-store.ts](../src/main-thread/memory-store.ts) 与 [memory-tool.ts](../src/main-thread/memory-tool.ts) 在 `write_long_term_memory` 中新增 `operation: { kind: "forget", ref }`，强制 `basis: "requested"`、校验条目版本，复用不可撤销清理与全局 `forgottenAt` 水位线。
  - **通用事实记录与三类可扩展追踪口径**：[goal-schema.ts](../src/main-thread/goal-schema.ts) 执行 `goals.db` `user_version 1 -> 2` 原子迁移（`workouts` 放宽类别并新增可空 `value`/`unit`，`trackers` 与 `tracker_proposals` 扩展为 `weekly_count`/`weekly_sum`/`value_trend` + 类别集合 + 可空单位，旧数据无损映射）；[goal-actions.ts](../src/main-thread/goal-actions.ts)、[goal-store.ts](../src/main-thread/goal-store.ts)、[goal-tool.ts](../src/main-thread/goal-tool.ts) 实现类别与单位安全同义词归一化（不做隐式跨单位折算）、三类统计计算与 `query_goals(categories)`；[web/app/goals/](../web/app/goals) 与 [web/app/chat/](../web/app/chat) 同步展示三类追踪项统计、通用事实记录与聊天追踪建议卡片（不添加页面手动新增/编辑/删除通用记录表单）。
  - **`read_web_page` 支持公网 PDF**：[fetch-url.ts](../src/main-thread/fetch-url.ts) 抽离内存级公网字节拉取函数（复用全量 DNS SSRF 与逐跳重定向校验、20 MB / 30 秒超时，不落盘工作区）；[search-tool.ts](../src/main-thread/search-tool.ts) 对 `.pdf` 及 `/pdf/` 链接绕过 AnySearch 直走宿主拉取与受限 PDF Worker（15 秒超时）提取正文，进入临时上下文隔离并与普通网页共用 4 页预算，顺手修正描述文案「两页 -> 四页」。
- 本地 `npm run format`、`npm run build:web` 与 `npm run check`（134 个文件零警告、前后端 `tsc` 零错误）通过；核心 + P1 新测试（[p1-capabilities.test.ts](../test/p1-capabilities.test.ts)、`goal`、`memory`、`web-search`、`search-scope`、`fetch-url`，含 Chromium）64/64 通过，集成 + 浏览器回归（`main-thread`、`admin-console`、`output-files`、`shared-web`、`web-auth`、`attachment-store`、`reply-markdown`，含 Chromium）62/63 通过（1 项因本机未装 Typst 条件跳过，0 失败）。未改动依赖、systemd、Nginx、登录或模型策略配置。
- 切换前与停服后均确认 `assistant`（7 个队列）与 `lxy`（2 个队列）全部空闲（`busy = 0`）；停服一致备份位于 `/var/backups/personal-assistant/p1-capabilities-20261126T113205Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 `assistant-web.service`、`personal-assistant.service` 与 `personal-assistant-lxy.service` 均为 `active`，近 2 分钟无错误日志，VPS 可用内存约 569 MiB、未使用 Swap。两账号 `goals.db` 均已完成 `user_version = 2` 迁移且 `PRAGMA foreign_key_check` 为 0 错误。本机 `primary /api/main`、`primary /api/goals`、`lxy /api/main`、`lxy /api/goals` 与 `public /login` 均返回 `200`；首页引用新版 `index-DuLmh9N6.js` 与 `index-BJDpk2U2.css`。公网 `/`、`/goals`、`/memory`、`/admin` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/models`、新版 JS/CSS 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，因本版包含 `goals.db` `user_version 1 -> 2` 结构迁移，需等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261126-stop-icon-button-01`，并视需要从 `/var/backups/personal-assistant/p1-capabilities-20261126T113205Z/` 还原对应账号的 `goals.db` 后重启。

## 41. 超长截图自动切片预处理与图片超限错误分类上线

- 2026-11-26 发布 `/opt/personal-assistant/releases/20261126-image-slice-fix-01`，上一版 `/opt/personal-assistant/releases/20261126-p1-capabilities-01` 保留。修复发送手机超长截图（如 `1014 × 12756`）时触发上游视觉模型单边 `8192 px` 限制返回 `400` 且前端笼统提示「模型服务返回异常」的问题。
- 新增 [attachment-image.ts](../src/main-thread/attachment-image.ts) 与 [attachment-image-worker.ts](../src/main-thread/attachment-image-worker.ts)，并接入 [attachment-context.ts](../src/main-thread/attachment-context.ts)：普通图片（宽高均 `<= 4096 px`）仅做纯 JS 头部宽高探测后原样直传；超长截图在受限 Worker（复用现有 `@silvia-odwyer/photon-node`，15 秒超时、用完即销毁释放内存）中保持原宽度垂直切分为多段（单段最大 `3600 px`、重叠 `120 px`、最多 8 段）并标明顺序传给模型，超宽图等比缩放，超过 4000 万像素的原图拒绝解码防 OOM；原件文件不修改。同时在 [request-error.ts](../src/main-thread/request-error.ts) 中新增 `invalid_image` 错误码以明确提示图片像素/格式超限。未改动前端、依赖、数据库结构、systemd、Nginx、登录或模型策略配置。
- 本地 `npm run format`、`npm run check`（145 个文件零警告）与 [attachment-image.test.ts](../test/attachment-image.test.ts)、[attachment-store.test.ts](../test/attachment-store.test.ts)（5/5）及 `test/main-thread.test.ts` 的 `chat attachments` 套件（5/5 非浏览器项）全部通过。
- 切换前与停服后均确认 `assistant`（7 队列）与 `lxy`（2 队列）全部空闲（`busy = 0`）；停服一致备份位于 `/var/backups/personal-assistant/image-slice-fix-20261126T134222Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 `assistant-web.service`、`personal-assistant.service` 与 `personal-assistant-lxy.service` 均为 `active`，近 2 分钟无错误日志，VPS 可用内存约 576 MiB、未使用 Swap（此前已清理 45 个旧 release 与 41 份旧备份，根分区可用空间约 17 GiB）。本机 `primary /api/main`、`lxy /api/main` 与 `public /login` 均返回 `200`；公网 `/`、`/goals`、`/memory`、`/admin` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/models`、`/assets/index-DuLmh9N6.js` 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261126-p1-capabilities-01` 后重启，不覆盖用户数据目录；本版无数据迁移或配置变更。

## 42. 模型自主判断事实记录与目标工具授权放宽上线

- 2026-11-26 发布 `/opt/personal-assistant/releases/20261126-model-driven-goal-record-01`，上一版 `/opt/personal-assistant/releases/20261126-image-slice-fix-01` 保留。依据 [ADR 0035](adr/0035-model-driven-goal-recording.md) 将 `save_goal_record` 调整为由模型自主判断记录本人已发生的打卡/目标相关事实（含本会话上传的运动/健康数据截图与纠错，成功后简短顺带告知），并移除 `manage_goals` 的 `userRequest` 原文逐字校验。
- [goal-tool.ts](../src/main-thread/goal-tool.ts) 移除 `save_goal_record` 与 `manage_goals` 的 `userRequest` 参数与原文校验；`add_tracker` 与 `edit_tracker` 统一走聊天内「是/否」确认卡片，其余目标/资料/关联/暂停恢复操作由模型按用户明确意图直接执行。[main-thread.ts](../src/main-thread/main-thread.ts) 对本会话附件任务默认开放 `recordFromAttachment`（不再受 `requestsAttachmentRecord` 正则拦截），跨会话附件回读保持只读禁止写入，并移除旧的 `awaitingAttachment` 服务端硬回复拦截。未改动前端、依赖、数据库结构、systemd、Nginx、登录或模型策略配置。
- 本地 `npm run format`、`npm run check`（145 个文件零警告）与 [goal.test.ts](../test/goal.test.ts)、[p1-capabilities.test.ts](../test/p1-capabilities.test.ts)（16/16，含 Chromium）及 [main-thread.test.ts](../test/main-thread.test.ts) 的 `chat attachments` 套件（10/10，含 Chromium）全部通过。
- 切换前与停服后均确认 `assistant`（7 队列）与 `lxy`（2 队列）全部空闲（`busy = 0`）；停服一致备份位于 `/var/backups/personal-assistant/model-driven-goal-record-20261126T143155Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 `assistant-web.service`、`personal-assistant.service` 与 `personal-assistant-lxy.service` 均为 `active`，近 2 分钟无错误日志，VPS 可用内存约 552 MiB、未使用 Swap。本机 `primary /api/main`、`lxy /api/main` 与 `public /login` 均返回 `200`；公网 `/`、`/goals`、`/memory`、`/admin` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/models`、`/assets/index-DuLmh9N6.js` 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261126-image-slice-fix-01` 后重启，不覆盖用户数据目录；本版无数据迁移或配置变更。

## 43. 每轮时间上下文补全星期与明确系统时钟指引上线

- 2026-11-26 发布 `/opt/personal-assistant/releases/20261126-turn-weekday-time-01`，上一版 `/opt/personal-assistant/releases/20261126-model-driven-goal-record-01` 保留。修复模型在普通对话中自行推算星期易错（如将周四算成周三）以及忽略临时时间块声称不知道当前几点的问题。
- [goal-calendar.ts](../src/main-thread/goal-calendar.ts) 新增 `weekday(timestamp)` 按用户时区输出中文星期；[goal-tool.ts](../src/main-thread/goal-tool.ts) 保持 ADR 0020 临时上下文注入（不破坏前缀缓存），将所有主会话与旁聊每轮附带的时间块更新为明确包含日期、星期与 24 小时制本地时间的「当前真实时间」；[proactive-runner.ts](../src/main-thread/proactive-runner.ts) 后台定时任务同步补上星期几；[pi-session.ts](../src/main-thread/pi-session.ts) 在静态系统提示词中明确告知模型直接以每轮消息前的「当前真实时间」上下文块为准。未改动前端、依赖、数据库结构、systemd、Nginx、登录或模型策略配置。
- 本地 `npm run format`、`npm run check`（145 个文件零警告）与 [p1-capabilities.test.ts](../test/p1-capabilities.test.ts)（含跨时区/跨日 `GoalCalendar.weekday` 与时间块注入新用例，5/5）、[goal.test.ts](../test/goal.test.ts) 及 [memory.test.ts](../test/memory.test.ts)（含静态首部系统提示词前缀缓存一致性校验）全部通过。
- 切换前与停服后均确认 `assistant`（7 队列）与 `lxy`（2 队列）全部空闲（`busy = 0`）；停服一致备份位于 `/var/backups/personal-assistant/turn-weekday-time-20261126T145308Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 `assistant-web.service`、`personal-assistant.service` 与 `personal-assistant-lxy.service` 均为 `active`，近 2 分钟无错误日志，VPS 可用内存约 568 MiB、未使用 Swap。本机 `primary /api/main`、`lxy /api/main` 与 `public /login` 均返回 `200`；公网 `/`、`/goals`、`/memory`、`/admin` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/models` 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261126-model-driven-goal-record-01` 后重启，不覆盖用户数据目录；本版无数据迁移或配置变更。

## 41. 后台工作引擎与通知底座上线（阶段 2）

- 2026-11-26 发布 `/opt/personal-assistant/releases/20261126-proactive-jobs-01`，上一版 `/opt/personal-assistant/releases/20261126-p1-capabilities-01` 保留。依据 [ADR 0032](adr/0032-background-job-execution-and-isolation.md)、[ADR 0033](adr/0033-scheduled-jobs-and-task-management.md)、[ADR 0034](adr/0034-proactive-messages-and-notification-events.md)、更新后的 [GLOSSARY.md](GLOSSARY.md) 与 `.scratch/proactive-jobs/spec.md`，落地每账号独立的后台定时任务引擎与统一主动通知底座：
  - **调度、持久化与后台执行**：新增 [proactive-schedule.ts](../src/main-thread/proactive-schedule.ts)（按 `ASSISTANT_TIME_ZONE` 支持一次性/每天/每周/每月 4 类结构化周期与小月落月末、1 小时停机宽限）、[proactive-store.ts](../src/main-thread/proactive-store.ts)（每账号独立 `proactive.db`，上限 50 个启用任务、每任务保留最近 20 次执行记录、统一通知表与去重键）、[proactive-runner.ts](../src/main-thread/proactive-runner.ts)（独立 1 路后台串行槽；直接提醒直发主会话；助理执行采用独立后台上下文、5 分钟超时、研报级 12/8/4 搜索预算、工作区与 `export_file`、只读记忆与目标、自动附带最近 1 次成功汇报作去重参考、失败退避重试 2 次后向主会话简报失败、支持手动试跑且不改下次调度时间并防并发重入）与 [proactive-tool.ts](../src/main-thread/proactive-tool.ts)（对话侧 `manage_scheduled_jobs` 工具）。
  - **主会话主动消息、长回复通知与路由**：[request-store.ts](../src/main-thread/request-store.ts) 增量追加可空 `proactive_meta` 列；[transcript.ts](../src/main-thread/transcript.ts) 与 [main-thread.ts](../src/main-thread/main-thread.ts) 支持主会话无前置用户气泡、带来源标签的助理主动消息及前台长回复（耗时 `≥ 20s` 且无活跃 SSE 连接）自动写通知；[http.ts](../src/main-thread/http.ts)、[sse.ts](../src/main-thread/sse.ts)、[web.ts](../src/main-thread/web.ts) 与 [web-auth.ts](../src/main-thread/web-auth.ts) 新增 `/api/tasks*`、`/api/notifications*`、`/tasks` 路由及目录流 `tasks`/`notifications` 事件。未改动依赖、systemd、Nginx、登录或模型策略配置。
  - **前端统一 SPA**：新增 [web/app/tasks/](../web/app/tasks) 页面并置于侧栏「目标」与「长期记忆」之间（支持查看、执行记录、暂停/恢复、编辑、删除与「立即试跑一次」，无手动新建按钮）；[App.tsx](../web/app/App.tsx)、[Sidebar.tsx](../web/app/chat/Sidebar.tsx) 与 [MessageList.tsx](../web/app/chat/MessageList.tsx) 支持未读通知红点、打开对应会话自动标为已读及主会话主动消息来源标签渲染。
- 本地 `npm run format`、`npm run build:web` 与 `npm run check`（142 个文件零警告、前后端 `tsc` 零错误）通过；新增 [proactive-jobs.test.ts](../test/proactive-jobs.test.ts)（5 项，含 Chromium 端到端）及核心回归（`main-thread`、`threads`、`web-auth`、`shared-web`、`output-files`、`p1-capabilities`、`sse`，含 Chromium）全部通过（仅本机未装 Typst 的 1 项条件跳过）。
- 切换前与停服后均确认 `assistant`（7 个队列）与 `lxy`（2 个队列）全部空闲（`busy = 0`）；停服一致备份位于 `/var/backups/personal-assistant/proactive-jobs-20261126T122912Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 `assistant-web.service`、`personal-assistant.service` 与 `personal-assistant-lxy.service` 均为 `active`，近 2 分钟无错误日志，VPS 可用内存约 571 MiB、未使用 Swap。两账号均已按各自非 root 账号与 `0600` 权限初始化独立 `proactive.db`。本机 `primary /api/main`、`primary /api/tasks`、`primary /api/notifications`、`lxy /api/main`、`lxy /api/tasks`、`lxy /api/notifications` 与 `public /login` 均返回 `200`；首页引用新版 `index-BeduX5D6.js` 与 `index-CF93ocaN.css`。公网 `/`、`/goals`、`/tasks`、`/memory`、`/admin` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/tasks`、`/api/notifications`、`/api/models`、新版 JS/CSS 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261126-p1-capabilities-01` 后重启，不覆盖用户数据目录；新增 `proactive.db` 与可空 `proactive_meta` 列均不影响旧版运行。

## 42. 回复 LaTeX 数学公式渲染修复上线

- 2026-11-26 发布 `/opt/personal-assistant/releases/20261126-latex-math-01`，上一版 `/opt/personal-assistant/releases/20261126-proactive-jobs-01` 保留。修复模型回复中包含 LaTeX 数学公式时无法渲染且下标/双反斜杠被 `marked` 破坏的问题。
- 在 `devDependencies` 引入 `katex` 与 `@types/katex`（纯前端构建时打入 `web/main-chat/dist/`，VPS 无需新增运行时依赖）；[markdown.ts](../web/app/chat/markdown.ts) 注册 `marked` 块级与行内 LaTeX 词法扩展，支持 `$$...$$`、`\[...\]`、`$...$`、`\(...\)`，固定 `trust: false`、`throwOnError: false`、`strict: false`、`output: "htmlAndMathml"`，排除跨反引号与价格误判，块级公式套用 `.math-scroll` 横向滚动容器；[web.ts](../src/main-thread/web.ts) 扩展 `builtAsset` 放行 `.woff2`/`.woff`/`.ttf` 字体资源及对应 `font/*` MIME（继续受同源 CSP 与登录态保护）；[chat.css](../web/app/chat/chat.css) 补充主题颜色继承与 `.math-scroll` 样式。未改动数据库结构、systemd、Nginx、登录或模型策略配置。
- 本地 `npm run format`、`npm run build:web` 与 `npm run check`（145 个文件零警告、前后端 `tsc` 零错误）通过；[reply-markdown.test.ts](../test/reply-markdown.test.ts) 2/2 项 Chromium 端到端测试通过（含新增 4 种公式定界符、价格/代码/未闭合草稿保护、`\href{javascript:...}` 拦截与 `.woff2` 字体资源验证）。
- 切换前与停服后均确认 `assistant`（7 个队列）与 `lxy`（2 个队列）全部空闲（`busy = 0`）；停服一致备份位于 `/var/backups/personal-assistant/latex-math-20261126T142316Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 `assistant-web.service`、`personal-assistant.service` 与 `personal-assistant-lxy.service` 均为 `active`，近 2 分钟无错误日志，VPS 可用内存约 566 MiB、未使用 Swap。本机 `primary /api/main`、`primary /assets/KaTeX_Main-Regular-B22Nviop.woff2`、`lxy /api/main` 与 `public /login` 均返回 `200`；首页引用新版 `index-oSq8qUPW.js` 与 `index-D8hwKWFA.css`。公网 `/`、`/goals`、`/tasks`、`/memory`、`/admin` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、新版 JS/CSS、KaTeX `.woff2` 字体与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261126-proactive-jobs-01` 后重启，不覆盖用户数据目录；本版无数据迁移或配置变更。

## 43. KaTeX 内联样式 CSP 放行与块级公式裁切修复上线

- 2026-11-26 发布 `/opt/personal-assistant/releases/20261126-latex-csp-fix-01`，上一版 `/opt/personal-assistant/releases/20261126-latex-math-01` 保留。修复线上 KaTeX 上下标错位与块级公式上下被截断的问题。
- 根因定位与改动：[web.ts](../src/main-thread/web.ts) 原响应头 CSP 仅设 `default-src 'self'`，静默拦截了 KaTeX 排版依赖的内联 `style` 属性（`.vlist` 高度、偏移与分数线宽度），导致上下标与分式坍塌；现最小权限放行 `style-src 'self' 'unsafe-inline'`（脚本仍严格 `default-src 'self'`，KaTeX 仍保持 `trust: false`）。同步更新 [chat.css](../web/app/chat/chat.css) 将 `.math-scroll` 改为 `overflow-y: visible; padding: 8px 0;` 并补充 `.katex-display` 内边距，消除块级公式垂直裁切。未改动依赖、数据库、systemd、Nginx、登录或模型策略配置。
- 本地 `npm run format`、`npm run build:web` 与 `npm run check`（145 个文件零警告）通过；[reply-markdown.test.ts](../test/reply-markdown.test.ts)、`web-auth.test.ts` 与 `shared-web.test.ts` 共 12/12 项通过，新增 Chromium 几何断言校验 `.vlist` 高度生效及块级公式无垂直裁切。
- 切换前与停服后均确认 `assistant`（7 个队列）与 `lxy`（2 个队列）全部空闲（`busy = 0`）；停服一致备份位于 `/var/backups/personal-assistant/latex-csp-fix-20261126T143855Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 `assistant-web.service`、`personal-assistant.service` 与 `personal-assistant-lxy.service` 均为 `active`，近 2 分钟无错误日志，VPS 可用内存约 553 MiB、未使用 Swap。响应头实测返回 `style-src 'self' 'unsafe-inline'`；本机 `primary /api/main`、`primary /assets/KaTeX_Main-Regular-B22Nviop.woff2`、`lxy /api/main` 与 `public /login` 均返回 `200`；首页引用新版 `index-TVuLXqyE.js` 与 `index-DdJ7mihU.css`。公网 `/`、`/goals`、`/tasks`、`/memory`、`/admin` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、新版 JS/CSS、KaTeX `.woff2` 字体与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261126-latex-math-01` 后重启，不覆盖用户数据目录；本版无数据迁移或配置变更。

## 44. 纯附件自主记录事实修复与 steering 写入修复上线

- 2026-11-26 发布 `/opt/personal-assistant/releases/20261126-bare-attachment-record-01`，上一版 `/opt/personal-assistant/releases/20261126-turn-weekday-time-01` 保留。修复用户仅发送附件（无附带文字）时模型跳过 `save_goal_record` 调用的问题，以及附件回复中途插入文字（steering）锁死 `save_goal_record` 的缺陷。
- 根因与改动：[attachment-context.ts](../src/main-thread/attachment-context.ts) 按来源与是否带文字拆分附件前言，纯附件消息移除与自主记录冲突的「只按用户当前问题」限制，明确允许结合会话上下文直接调用 `save_goal_record` 记录本人已发生事实（跨会话附件回读保持只读禁写）；[goal-tool.ts](../src/main-thread/goal-tool.ts) 在规则与工具描述中明确纯附件轮次应直接尝试调用，不受历史旧报错惯性影响；[main-thread.ts](../src/main-thread/main-thread.ts) 在 steering 插入交付时同步重置 `active.attachmentTask = false` 修复后续 `save_goal_record` 报 `NO_ACTIVE_REQUEST`，并清理 `#promptWithAttachments` 中无调用方的 `previous` 残留代码。未改动前端、依赖、数据库、systemd、Nginx、登录或模型策略配置。
- 本地 `npm run format`、`npm run check`（145 个文件零警告）与 [attachment-store.test.ts](../test/attachment-store.test.ts)、[goal.test.ts](../test/goal.test.ts)、[p1-capabilities.test.ts](../test/p1-capabilities.test.ts)（19/19，含 Chromium）及 [main-thread.test.ts](../test/main-thread.test.ts) 的 `chat attachments` 与 `steer` 套件（12/12，含 Chromium）全部通过。
- 切换前与停服后均确认 `assistant`（8 个队列）与 `lxy`（2 个队列）全部空闲（`busy = 0`）；停服一致备份位于 `/var/backups/personal-assistant/bare-attachment-record-20261126T153458Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 `assistant-web.service`、`personal-assistant.service` 与 `personal-assistant-lxy.service` 均为 `active`，近 2 分钟无错误日志，VPS 可用内存约 555 MiB、未使用 Swap。本机 `primary /api/main`、`lxy /api/main` 与 `public /login` 均返回 `200`；公网 `/`、`/goals`、`/tasks`、`/memory`、`/admin` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/models` 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261126-turn-weekday-time-01` 后重启，不覆盖用户数据目录；本版无数据迁移或配置变更。

## 45. 阶段 3A 客户端设备认证底座与聚合事件流上线

- 2026-11-27 发布 `/opt/personal-assistant/releases/20261127-client-api-foundation-01`，上一版 `/opt/personal-assistant/releases/20261126-bare-attachment-record-01` 保留。依据 [ADR 0037](adr/0037-device-token-client-auth.md)、[ADR 0038](adr/0038-android-no-gms-proactive-push.md) 与 `.scratch/client-api-foundation/spec.md`，落地原生客户端设备令牌认证与用户级聚合事件流底座：
  - **Nginx 与设备令牌认证**：[chat.liusolo.top.shared.nginx.conf](../deploy/chat.liusolo.top.shared.nginx.conf) 新增独立 `location /api/client/` 块放行 `Authorization` 头（`location /` 继续清空 `Authorization`）；[shared-web-auth-store.ts](../src/main-thread/shared-web-auth-store.ts) 在 `auth.db` 增量建 `device_token` 表（仅存 SHA-256 哈希，改密与停用账号同事务全量清理）；新增 [client-auth.ts](../src/main-thread/client-auth.ts) 提供 `/api/client/login`（带失败限流）、`/logout`、`/devices`、`DELETE /devices/:id` 及在线流即时断开；[shared-web.ts](../src/main-thread/shared-web.ts) 与 [admin-http.ts](../src/main-thread/admin-http.ts) 接入 `/api/client/v1/*` 鉴权转发（显式 `403` 拦截 `/admin`）及管理员改密/停用账号即时踢断客户端长连接。
  - **用户级聚合事件流**：[proactive-store.ts](../src/main-thread/proactive-store.ts) 为对外通知补齐 `seq` 序号并新增 `latestNotificationSeq`、`listNotificationsAfter` 与新增通知订阅；[thread-directory.ts](../src/main-thread/thread-directory.ts)、[sse.ts](../src/main-thread/sse.ts) 与 [http.ts](../src/main-thread/http.ts) 新增 `GET /api/events`（客户端经 `GET /api/client/v1/events` 访问），支持 `ready` 快照、实时 `notification`/`notifications_summary`/`directory`/`tasks`/`models` 推送、15 秒心跳及基于 `afterNotificationSeq` / `Last-Event-ID` 的断线补推。未改动前端与依赖。
- 本地 `npm run format`、`npm run check`（147 个文件零警告）与新增 [client-api.test.ts](../test/client-api.test.ts)（4 项），连同 `shared-web.test.ts`、`admin-console.test.ts`、`web-auth.test.ts`、`sse.test.ts`（含 Chromium 端到端共 21/21）、`proactive-jobs.test.ts` 与 `tasks.test.ts` 全部通过。
- 切换前与停服后均确认 `assistant`（8 个队列）与 `lxy`（2 个队列）全部空闲（`busy = 0`）；停服一致备份位于 `/var/backups/personal-assistant/client-api-foundation-20261127T053128Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release`、`nginx-shared.conf.bak` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 同步更新 `/etc/nginx/sites-available/personal-assistant-shared` 并经 `nginx -t` 校验重载；上线后 `assistant-web.service`、`personal-assistant.service` 与 `personal-assistant-lxy.service` 均为 `active`，近 2 分钟无错误日志，VPS 可用内存约 581 MiB、未使用 Swap。本机 `primary /api/main`、`lxy /api/main`、`public /login` 均返回 `200`，`public /api/client/v1/session` 返回 `401`；公网 `/`、`/goals`、`/tasks`、`/memory`、`/admin` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/models`、`/api/client/v1/session`、`/api/client/devices` 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261126-bare-attachment-record-01` 并还原备份中的 `nginx-shared.conf.bak` 后重启与重载 Nginx，不覆盖用户数据目录；`auth.db` 新增的 `device_token` 表不影响旧版运行。

## 46. 上游流式空闲超时熔断与思考状态提示上线

- 2026-11-27 发布 `/opt/personal-assistant/releases/20261127-stream-idle-timeout-01`，上一版 `/opt/personal-assistant/releases/20261127-client-api-foundation-01` 保留。修复上游模型 API 持续发送 SSE keep-alive 但长时间无实质输出导致单条请求永久卡在 `running` 的问题，并补充思考阶段状态提示。
- 根因与改动：[main-thread.ts](../src/main-thread/main-thread.ts) 为流式回复增加事件级空闲超时（`defaultStreamIdleTimeoutMs = 180_000`，3 分钟），在 `prompting` 与 `agent_start`/`turn_start`/`message_update`/`message_end` 重置计时，在工具执行期间（`tool_execution_start` 至并发工具全部 `tool_execution_end`）暂停计时避免误杀慢工具，超时后自动中止挂起请求并归类为 `failed` + `timeout`（支持一键重发）；同时在 `thinking_start`/`thinking_delta` 推送 `activity: "正在思考"` 并在 `thinking_end`/`text_delta` 或进入工具时清除；[thread-directory.ts](../src/main-thread/thread-directory.ts) 透传可选 `streamIdleTimeoutMs`。未改动前端、依赖、数据库、systemd、Nginx、登录或模型策略配置。
- 本地 `npm run format`、`npm run check`（148 个文件零警告）、新增 [stream-idle-timeout.test.ts](../test/stream-idle-timeout.test.ts)（3/3）及 [main-thread.test.ts](../test/main-thread.test.ts) 的 `failed|stop|steer` 回归（5/5 非浏览器项）全部通过。
- 切换前与停服后均确认 `assistant`（9 个队列）与 `lxy`（2 个队列）全部空闲（`busy = 0`）；停服一致备份位于 `/var/backups/personal-assistant/stream-idle-timeout-20261127T094313Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 `assistant-web.service`、`personal-assistant.service` 与 `personal-assistant-lxy.service` 均为 `active`，近 2 分钟无错误日志，VPS 可用内存约 579 MiB、未使用 Swap。本机 `primary /api/main`、`lxy /api/main`、`public /login` 返回 `200`，`public /api/client/v1/session` 返回 `401`；公网 `/`、`/goals`、`/tasks`、`/memory`、`/admin` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/models`、`/api/client/v1/session` 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261127-client-api-foundation-01` 后重启，不覆盖用户数据目录；本版无数据迁移或配置变更。

## 47. 阶段 4A 实时语音服务端通道与云端供应商接入上线

- 2026-11-28（北京时间）发布 `/opt/personal-assistant/releases/20261128-realtime-voice-01`，并随后增量发布 `/opt/personal-assistant/releases/20261128-realtime-voice-02`（补齐火山引擎 V3 TokenPlan 单 `x-api-key` 鉴权模式 `ASSISTANT_VOICE_VOLC_API_KEY`，兼容旧版 `APP_KEY` + `ACCESS_KEY`），上一版 `/opt/personal-assistant/releases/20261127-stream-idle-timeout-01` 保留。依据 [ADR 0039](adr/0039-realtime-barge-in-voice-architecture.md) 与 `.scratch/realtime-voice/spec.md`，上线全双工实时可打断语音服务端通道（[ws-server.ts](../src/main-thread/ws-server.ts)、[voice-types.ts](../src/main-thread/voice-types.ts)、[voice-config.ts](../src/main-thread/voice-config.ts)、[voice-speech.ts](../src/main-thread/voice-speech.ts)、[voice-providers.ts](../src/main-thread/voice-providers.ts)、[voice-gateway.ts](../src/main-thread/voice-gateway.ts)），并同步更新 Nginx 共享入口新增 `location = /api/client/v1/voice` WebSocket 升级路由，以及两账号 systemd drop-in `65-voice.conf`（先设 `ASSISTANT_VOICE_ENABLED=0`，再加载 `/etc/personal-assistant/voice.env`）。未改动 Web 前端与依赖。
- 本地 `npm run check`（156 个文件零警告）及 [realtime-voice.test.ts](../test/realtime-voice.test.ts)、[voice-speech-and-providers.test.ts](../test/voice-speech-and-providers.test.ts) 共 13/13 项全部通过。
- 切换前与停服后均确认 `assistant`（9 个队列）与 `lxy`（2 个队列）全部空闲（`busy = 0`）；停服一致备份位于 `/var/backups/personal-assistant/realtime-voice-20261127T172957Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release`、`nginx-shared.conf.bak` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 同步更新 `/etc/nginx/sites-available/personal-assistant-shared` 并经 `nginx -t` 校验重载；为两账号安装 `/etc/systemd/system/{personal-assistant,personal-assistant-lxy}.service.d/65-voice.conf` 并 `systemctl daemon-reload`；在 VPS 写入 `/etc/personal-assistant/voice.env`（`0600`，`root:root`，配置阿里云百炼 ASR 与火山引擎 TokenPlan TTS 凭据）后重启两个账号服务。上线后 3 个服务均为 `active`，近 2 分钟无错误日志，VPS 可用内存约 565 MiB、未使用 Swap。本机 `primary /api/main`、`lxy /api/main`、`public /login` 均返回 `200`，`primary` 与 `lxy` 的 `/api/voice/status` 均返回 `{"enabled":true,"defaultVoice":"zh_female_xiaohe_uranus_bigtts","voices":[{"id":"zh_female_xiaohe_uranus_bigtts","label":"小何 2.0"}]}`，`public /api/client/v1/voice/status` 匿名返回 `401`；公网 `/`、`/goals`、`/tasks`、`/memory`、`/admin` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/models`、`/api/client/v1/session`、`/api/client/v1/voice/status` 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261127-stream-idle-timeout-01`，还原备份中的 `nginx-shared.conf.bak`，移除两处 `65-voice.conf` 并 `systemctl daemon-reload` 后重启服务与重载 Nginx，不覆盖用户数据目录。

## 48. 管理后台已停用模型残留阻断用户模型分配修复上线

- 2026-11-28（北京时间）发布 `/opt/personal-assistant/releases/20261128-admin-stale-models-01`，上一版 `/opt/personal-assistant/releases/20261128-realtime-voice-02` 保留。修复管理后台停用模型或供应商后 `user_allowed_models` 残留已停用条目，导致勾选新模型保存分配时被后端校验拦截且顶部报错不易察觉的问题。
- 后端 [admin-model-store.ts](../src/main-thread/admin-model-store.ts) 在 `upsertProvider` / `upsertModel` 停用时同步清理 `user_allowed_models` 对应记录，并在 `overview()` 按当前已启用模型集合过滤 `allowedModelKeys` 与 `defaultModelKey`（兼容线上已有残留数据）；前端 [AdminApp.tsx](../web/app/admin/AdminApp.tsx) 在初始化草稿与保存提交时按已启用模型集合过滤，补齐 `saveUserModels` 异常捕获，并在各用户分配卡片内就近展示保存结果提示。未修改依赖、数据库表结构、systemd、Nginx、登录或语音配置。
- 本地 `npm run format`、`npm run build:web` 与 `npm run check`（156 个文件零警告）通过；`CHROMIUM_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" node --test test/admin-console.test.ts`（4/4，含新增残留回归用例与浏览器 UI 测试）全部通过。
- 停服一致备份位于 `/var/backups/personal-assistant/admin-stale-models-20261127T190446Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 上线后 `assistant-web.service`、`personal-assistant.service` 与 `personal-assistant-lxy.service` 均为 `active`，无错误日志，VPS 可用内存约 544 MiB、未使用 Swap。本机 `primary /api/main`、`lxy /api/main`、`public /login` 均返回 `200`，`public /api/client/v1/session` 返回 `401`；首页引用新版 `index-BAmE4ZAT.js` 与 `index-DdJ7mihU.css`；公网 `/`、`/goals`、`/tasks`、`/memory`、`/admin` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/models`、`/api/client/v1/session` 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261128-realtime-voice-02` 后重启，不覆盖用户数据目录；本版无数据迁移或配置变更。

## 49. 角色设定与一次性引导上线

- 2026-11-29（北京时间）发布 `/opt/personal-assistant/releases/20261129-persona-01`，上一版 `/opt/personal-assistant/releases/20261128-admin-stale-models-01` 保留。依据 `.scratch/assistant-persona/spec.md` 与 [词汇表](GLOSSARY.md) 中的角色设定定义，上线按账号保存的角色设定：
  - **服务端**：新增 [persona-store.ts](../src/main-thread/persona-store.ts)、[persona-context.ts](../src/main-thread/persona-context.ts)、[persona-prompt.ts](../src/main-thread/persona-prompt.ts) 与 [persona-tool.ts](../src/main-thread/persona-tool.ts)；[http.ts](../src/main-thread/http.ts) 提供 `GET/PUT /api/persona` 与草案 `confirm`/`cancel` 路由；[sse.ts](../src/main-thread/sse.ts) 的 `ready` 快照新增 `persona` 并推送 `persona` 事件；[main-thread.ts](../src/main-thread/main-thread.ts)、[request-store.ts](../src/main-thread/request-store.ts) 与 [transcript.ts](../src/main-thread/transcript.ts) 支持首次进入主会话时写入一条仅供展示、不进入模型上下文的引导消息（`display_kind = persona_onboarding`）。
  - **Web 与 Android**：[PersonaPanel](../web/app/chat/PersonaPanel.tsx) 及草案卡片接入 `/persona` 路由与聊天页入口；Android 客户端 `1.0.0+10` 同步右侧滑入面板、消息头与输入框称呼、语音字幕标签。
  - 未修改依赖、数据库表结构、systemd、Nginx、登录或模型配置；角色数据按账号惰性写入各自数据目录的 `persona.json`，随同批数据目录备份。
- 本地 `npm run format`、`npm run build:web` 与 `npm run check`（166 个文件零警告）通过；[persona.test.ts](../test/persona.test.ts)、[persona-onboarding.test.ts](../test/persona-onboarding.test.ts) 与 [persona-web.test.ts](../test/persona-web.test.ts) 8/8 通过（含 Chromium 端到端）；Android `flutter analyze` 与 26 项测试通过，Release APK `1.0.0+10` 已覆盖安装到小米 13。
- 切换前与停服后均确认 `assistant` 与 `lxy` 队列全部空闲（无 `queued`/`running` 请求）；停服一致备份位于 `/var/backups/personal-assistant/persona-20261129T060947Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 发布包经 `npm ci --omit=dev --ignore-scripts` 安装，`current` 原子切换后依次启动两个账号服务与入口服务。上线后 3 个服务均为 `active` 且按各自非 root 账号运行，近 3 分钟无 warning 及以上日志，VPS 可用内存约 563 MiB、未使用 Swap。本机 `primary /api/persona` 与 `lxy /api/persona` 均返回 `initialized:false`、`version:0` 的空快照（一次性引导留待用户首次打开聊天时触发，验收未主动写入）；Web 产物 `index-oMqPSdCf.js` 已包含角色设定面板。公网 `/`、`/goals`、`/tasks`、`/memory`、`/admin` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/persona`、`/api/models`、`/api/client/v1/session` 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261128-admin-stale-models-01` 后重启，不覆盖用户数据目录；本版无数据迁移，旧版不读取 `persona.json`。

## 50. Android 助理面板与原始记忆文档编辑上线

- 2026-11-29（北京时间）发布 `/opt/personal-assistant/releases/20261129-android-panel-01`，上一版 `/opt/personal-assistant/releases/20261129-persona-01` 保留。本版没有服务端代码变化：发布包内 `src/main-thread` 与 `web/main-chat/dist` 和上一版逐字节一致（发布前后 `http.ts`、`main-thread.ts`、`dist/index.html` 的 `sha256` 相同），重新发布只为把仅涉及 Android 客户端的能力固定到同一生产基线。未修改依赖、数据库结构、systemd、Nginx、登录、模型策略或语音配置。
- Android 客户端 `1.0.0+11` 将聊天页右上角角色按钮改为「助理面板」入口（`/panel/:threadId`，全屏右侧滑入），面板含模型 / 任务 / 角色与记忆三个等宽页签，并记住本账号上次打开的页签：模型页对当前会话即时切换模型与思考强度、归档会话禁用并说明原因；任务页按运行中 → 已启用 → 已暂停 → 已完成只读排序，默认 5 条可内联展开，失败任务按需读取执行记录首行原因；角色与记忆页进入现有 `/persona`，并新增 `/memory-doc` 原始 `MEMORY.md` 编辑器（保存、409「采用最新版 / 保留草稿按最新版基准保存」双选、422 内联错误、未保存离开拦截）。旧模型底部弹窗与角色浮动按钮已移除。
- 本地 `flutter analyze` 无问题，`flutter test` 32 项全部通过。新增 [assistant_panel_test.dart](../clients/android/test/assistant_panel_test.dart) 覆盖模型切换、任务排序/折叠/失败原因、记忆保存、422、409 双选与返回拦截；[persona_test.dart](../clients/android/test/persona_test.dart) 增加角色页未保存拦截与面板入口用例。
- 切换前与停服后均确认 `assistant`（主会话 + 9 个旁聊）与 `lxy`（主会话 + 2 个旁聊）全部队列空闲（`busy = 0`）；停服一致备份位于 `/var/backups/personal-assistant/android-panel-20261129T115103Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 发布包经 `npm ci --omit=dev --ignore-scripts` 安装，`current` 原子切换后依次启动两个账号服务与入口服务。上线后 3 个服务均为 `active` 且按各自非 root 账号运行，近 3 分钟无 warning 及以上日志，VPS 可用内存约 590 MiB、未使用 Swap。本机 `primary` 与 `lxy` 的 `/api/main`、`/api/memory`、`/api/tasks`、`/api/models`、`/api/persona` 均返回 `200`，`/api/tasks/nonexistent/runs` 返回 `404`（路由存在），`public /login` 返回 `200`，`public /api/client/v1/session` 返回 `401`；公网 `/`、`/goals`、`/tasks`、`/memory`、`/admin` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/memory`、`/api/tasks`、`/api/models`、`/api/persona`、`/api/client/v1/session` 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- Release APK `1.0.0+11`（`versionCode 11`）已生成于 `clients/android/build/app/outputs/flutter-apk/app-release.apk`（61.6 MB，`sha256 a1f68055…b7180d46e`），签名证书为 `CN=Personal Assistant`（SHA-256 `432047cc…02b2d6d9`）。打包后经数据线覆盖安装到小米 13（`2211133C`，`versionCode 10 → 11`），安装后冷启动正常且无崩溃日志。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261129-persona-01` 后重启，不覆盖用户数据目录；服务端代码与上一版一致，回退只影响发布记录。客户端回退需重新安装 `1.0.0+10` 或更早 APK。

## 51. M3.5 阶段③ 夜间复盘与长期记忆昼夜分工上线

- 2026-12-02（北京时间）发布 `/opt/personal-assistant/releases/20261202-nightly-reflection-01`，上一版 `/opt/personal-assistant/releases/20261129-android-panel-01` 保留。依据 [ADR 0041](adr/0041-nightly-reflection-and-memory-split.md) 与 `.scratch/nightly-reflection/spec.md`，上线阶段③的后台任务模块 5，共五个工单：
  - **昼夜分工（01）**：[memory-tool.ts](../src/main-thread/memory-tool.ts) 的对话工具只接受 `statement`；[memory-store.ts](../src/main-thread/memory-store.ts) 在白天写入入口硬拒绝推测（`day_inference`），陈述新增/更正、确认推测转正与显式忘记保持不变。
  - **开关与状态（02）**：[memory-reflection.ts](../src/main-thread/memory-reflection.ts) 在 `memory.db` 新增单行 `memory_reflection`（默认开启、游标、最近运行日期/时间/结果/条数/脱敏错误）；`GET /api/memory` 增加 `reflection`，新增 `PUT /api/memory/reflection`；`/memory` 页面顶部增加启停开关与运行状态条，设备令牌路径自动透传。
  - **调度与采集（03）**：[reflection-runner.ts](../src/main-thread/reflection-runner.ts) 按服务端时区每日 `03:30` 检查、`07:30` 前补跑一次；[reflection-collector.ts](../src/main-thread/reflection-collector.ts) 只读采集主会话、活跃与已归档旁聊中晚于忘记界线、近 14 天、最多 200 条用户原文（单条截断 500 字），跳过附件、网页正文与助理回复；开关关闭、无新消息或达到整理阈值时静默跳过并记录状态。
  - **执行与护栏（04）**：[reflection-executor.ts](../src/main-thread/reflection-executor.ts) 在一次性内存上下文中用账号默认模型执行，只挂载 [reflection-tool.ts](../src/main-thread/reflection-tool.ts) 的 `write_reflection_inference`；推测需两处独立证据且不得引用推测，单晚最多新增 5 条，单次超时 3 分钟，失败在窗口内退避 5 分钟重试一次，最终失败只写脱敏状态，不写聊天或通知。
  - **防僵尸复活（05）**：撤销推测类变更或忘记推测条目时写入 `memory_rejected_inference`（规范化正文、摘要、时间），保留最近 50 条、清理超过 30 天；复盘系统提示词注入只读禁区，写入时再按规范化正文硬拒绝（`rejected`）。
  - 未修改依赖、systemd 单元、Nginx、登录、模型策略或语音配置；`memory.db` 在首次启动时从 `user_version 3` 迁移到 `4`，只新增表，不改既有记忆条目、变更流水与撤销记录。
- 本地 `npm run format`、`npm run build:web` 与 `npm run check`（173 个文件零警告、前后端 `tsc` 零错误）通过；全量除 `realtime-voice` 外 242 项 0 失败（30 项浏览器用例未设 `CHROMIUM_BIN` 时跳过），`realtime-voice` 单独 6 项通过，`memory.test.ts` 在 Chromium 下 23 项通过；新增 `reflection-executor` 11 项与 `nightly-reflection` 5 项覆盖调度、采集、推断写入、护栏、重试、失败静默与防复活。
- 切换前与停服后均确认 `assistant`（12 个会话）与 `lxy`（4 个会话）全部队列空闲（`busy = 0`）；停服一致备份位于 `/var/backups/personal-assistant/nightly-reflection-20261202T074621Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 发布包经 `npm ci --omit=dev --ignore-scripts` 安装，`current` 原子切换后依次启动两个账号服务与入口服务。上线后 3 个服务均为 `active` 且按各自非 root 账号运行，无 warning 及以上日志，VPS 可用内存约 514 MiB、未使用 Swap。两账号 `memory.db` 的 `PRAGMA user_version` 均为 `4` 且存在 `memory_rejected_inference` 表；`GET /api/memory` 均返回 `200`，`reflection` 为默认开启、尚未运行（`lastStatus: null`），长期记忆条目完整（`assistant` 13 条、`lxy` 2 条）；`/api/tasks` 不包含夜间复盘。公网 `/`、`/goals`、`/tasks`、`/memory`、`/admin` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/memory`、`/api/tasks`、`/api/models`、`/api/persona`、`/api/client/v1/session` 与 `/pi/auth.json` 均返回 `401`；首页引用新版 `index-DqqfbdQO.js`。未向生产会话写入测试消息。
- 当日晚间处于刷新后的 `03:30–07:30` 窗口外，调度器不会补跑；首次夜间复盘将在下一个 `03:30` 触发，状态可在 `/memory` 页与 `GET /api/memory` 查看。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261129-android-panel-01` 后重启，不覆盖用户数据目录；旧版忽略新增表与 `reflection` 字段。若回退前已产生夜间推测，需要放弃时从上述备份还原对应账号的 `MEMORY.md` 与 `memory.db`，不要与其他批次状态混配。

## 52. 账号级 GitHub 代码仓只读接入上线

- 2026-12-04（北京时间）发布 `/opt/personal-assistant/releases/20261204-github-repository-access-02`，上一版 `/opt/personal-assistant/releases/20261202-nightly-reflection-01` 保留。依据 [ADR 0042](adr/0042-lightweight-github-repository-access.md) 与 `.scratch/github-repository-access/spec.md`，完成四个 GitHub 工单（服务端凭据、仓库浏览、代码搜索/提交历史/diff、Android 管理页），对应提交 `797f625`、`d0ca5e3`、`1d44317`、`b32f0ec`。
- **服务端**：新增 [github-store.ts](../src/main-thread/github-store.ts)、[github-client.ts](../src/main-thread/github-client.ts)、[github-access.ts](../src/main-thread/github-access.ts)、[github-tool.ts](../src/main-thread/github-tool.ts)；[http.ts](../src/main-thread/http.ts) 提供 `GET/PUT/DELETE /api/github` 与 `POST /api/github/test`，经共享入口自动透传为 `/api/client/v1/github*`；[thread-directory.ts](../src/main-thread/thread-directory.ts) 与 [main-thread.ts](../src/main-thread/main-thread.ts) 按账号 PAT 动态挂载 7 个只读工具并注入提示词段落。凭据写入 `<dataDir>/pi/github.json`（`0600`），缺失或损坏回退为未配置；不向定时任务、`/workspace` 或长期记忆写入仓库内容。支持按轮锁定 commit、单轮 12 次预算、单次 32 KB 截断、二进制/路径穿越拒绝与 15 秒超时。
- **Android**：客户端 `1.0.0+12` 在设置页新增「GitHub 代码仓」入口与独立管理页，支持掩码保存/更换 PAT、测试连接与刷新仓库列表、展示 Token 过期时间、内联错误与二次确认清除；界面不回显 Token。Widget 测试覆盖完整流程。
- 本地验证：`npm run check`（179 个文件零警告、前后端 `tsc` 零错误）与 `npm test` **229 通过、0 失败、30 跳过**（跳过项为未设置 `CHROMIUM_BIN` 的浏览器测试）；Android `flutter analyze` 无问题、`flutter test` **33/33** 通过。Release APK 为 `clients/android/build/app/outputs/flutter-apk/app-release.apk`，版本 `1.0.0+12`，大小 61,653,607 字节，`sha256 901c35b7…76a2d88`；本次未执行实机安装。
- 切换前与停服后均确认 `assistant`（11 个队列）与 `lxy`（3 个队列）全部为空（`busy = 0`）；停服一致备份位于 `/var/backups/personal-assistant/github-repository-access-20261204T095421Z/`（含 `assistant-data.tar.gz`、`lxy-data.tar.gz`、`previous-release` 与已校验的 `state.sha256`，排除 `pi/` 与 `web-auth.db*`）。
- 首个发布 `20261204-github-repository-access-01` 的发布包只带 `web/main-chat/dist`，遗漏 `login.html`、`login.css` 与 `web-session.js`，切换后 `/login` 返回 `503`。随即用完整 `web/main-chat` 重新打包为 `-02` 并切换；后续打包按 [部署命令](#1-准备发布内容) 使用整个 `web/main-chat`。`-01` 不作为回退目标。
- `-02` 发布包经 `npm ci --omit=dev --ignore-scripts` 安装，`current` 原子切换后依次启动两个账号服务与入口服务。上线后 3 个服务均为 `active` 且按各自非 root 账号运行，近 5 分钟无 warning 及以上日志，VPS 可用内存约 539 MiB、未使用 Swap。本机 `primary /api/main`、`lxy /api/main` 返回 `200`，两账号 `GET /api/github` 返回 `{"configured":false,"updatedAt":null}`；公网 `/` 返回 `303`，`/login` 返回 `200`，匿名 `/api/main`、`/api/client/v1/session`、`/api/github` 与 `/pi/auth.json` 均返回 `401`。未向生产会话写入测试消息。
- 如需回退，等两账号队列均空闲，停止 3 个服务，将 `current` 指回 `/opt/personal-assistant/releases/20261202-nightly-reflection-01` 后重启，不覆盖用户数据目录；本版无数据迁移，旧版不读取 `pi/github.json`。
