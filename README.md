# 个人助理（服务端）

一个只绑定回环地址的本地网关，提供已批准的 PWA 外壳和一个确定性的脚本化助理。M0 已实现；M1（飞书入口与真实助理）只有规格。

## 状态

| 切片 | 状态 | 内容 |
| --- | --- | --- |
| M0 | 已交付 | 三栏壳、SSE 事件流、SQLite 持久化、脚本化助理 |
| M1 | 规格就绪 | 飞书长连接入口、真实 `AgentSession`、stand-in worker |

- M0 规格：`.scratch/personal-assistant-m0/spec.md`
- M1 规格：`.scratch/personal-assistant-m1/spec.md`
- 架构草案：`docs/architecture.html`
- 视觉基线：`docs/pwa-mock.html`
- 词汇表：`docs/GLOSSARY.md`

## 布局

```
src/       网关、HTTP/SSE、SQLite store、脚本化助理
web/       静态壳（HTML/CSS/JS，无构建）
test/      node:test，HTTP/SSE 与浏览器冒烟
scripts/   reset 命令
docs/      架构、视觉基线、词汇表、项目约定
.scratch/  规格与实现 issue
```

## 运行

```sh
npm start
```

- 默认地址：`http://127.0.0.1:4173`
- 状态：`~/.pi/assistant/state.db`（SQLite），附件在 `~/.pi/assistant/uploads/`；`ASSISTANT_DATA_DIR` 可覆盖。
- `HOST` 不是回环地址时拒绝启动，除非设置 `ASSISTANT_ALLOW_REMOTE=1`。
- M0 没有认证；回环绑定是唯一的边界。

重置演示状态：

```sh
npm run reset
```

如果配置的 `HOST`/`PORT` 上有网关在运行，命令会走它的 loopback-only 端点，取消待执行的脚本回复；否则直接重置数据目录。

## 检查

```sh
npm test
npm run check
```

浏览器冒烟只验证渲染，需要 Chromium：

```sh
CHROMIUM_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" npm test
```

没有 `CHROMIUM_BIN`（或 PATH 上的 `chromium-docker`）时跳过浏览器用例，其余用例只走网关的 HTTP/SSE 接口。

## 接口契约

- `GET /`：返回壳（`web/index.html`、`web/app.css`、`web/app.js`）。
- `GET /api/state`：页面使用的状态快照。
- `GET /api/events`：SSE；第一条是 `snapshot`，之后的事件带 `seq`、`at` 和类型。
- `POST /api/messages`：`{ threadId?, text }`；`/运动 …` 路由到运动旁聊，并在原线程留一条指针。
- `POST /api/threads`：`{ title }`，创建一个旁聊。
- `POST /api/attachments`：原始字节加 `x-filename`、`content-type`；上限 10 MB；只接受图片、PDF 和纯文本。`GET /api/attachments/:id` 返回存储的字节。
- `POST /api/approvals/:id`：`{ decision: "confirm" | "decline" }`。
- `POST /api/dev/reset`：仅本机可调用，重置演示状态。

## 脚本化行为

不调用模型。任何消息都会立即回显，随后以 `message.delta` 流式返回一段短回复，然后落成一条助理消息：

- 运动线程里的消息把目标进度推进 7（上限 100）；
- 含“构建”的消息把构建任务推进一步，约四秒后请求确认；
- 上传的文件被保存、显示为卡片，并在对话里确认。

所有时间来自注入的 `Clock`/`Scheduler`；测试把延迟设为 0。

## 与 pi 的关系

M0 没有运行时依赖。M1 通过 npm 发布的 `@earendil-works/pi-coding-agent@1.5.2` 使用 `AgentSession`，不引用本地 pi checkout；升级 pi 时显式改版本。

`../pi` 是本地 agent 项目（pi 源码加 voice/memory 扩展），不是本项目的依赖。

## 数据与隐私

运行时数据不进入仓库。测试使用临时目录。M0 没有认证，不要把网关暴露到回环地址之外。
