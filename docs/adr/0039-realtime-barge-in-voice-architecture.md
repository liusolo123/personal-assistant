# 全双工实时可打断语音交互架构（级联流式 + 混搭云端语音）

为个人助理新增全双工、支持随时打断（Barge-in）的实时语音对话能力，采用**级联流式架构**并首版落地 **Flutter Android 原生端**，服务端协议保持端无关供后续 Mac SwiftUI 端复用：

1. **级联流式复用 Pi 主会话引擎**：端侧开启硬件回声消除（AEC）与本地语音活动检测（VAD），将 16kHz 16-bit 单声道 PCM 音频经 WebSocket 实时推至服务端；服务端流式转发至云端 ASR，定稿文本作为正常用户消息入队当前未归档 `MainThread`（完整复用长期记忆、共享目标、联网搜索、工作区、模型策略与 `requestAbort`），按轮临时附着轻量口语化提示并将思考强度临时降至该模型支持的最低非关闭档位（如 `minimal`，不关闭思考模式、不修改线程持久化设置与普通文字聊天行为），再将助理的流式回复经语音播报清洗与分句后实时推入双向流式 TTS，将 16kHz PCM 音频流回传端侧播放。对话原始历史保持纯文本主源，挂断后完整保留在当前会话中。
2. **云端语音供应商与抽象**：在生产 VPS（阿里云 ECS）实测 3 轮同口径对比后，采用可配置的 `AsrProvider` / `TtsProvider` 接口抽象，首版默认混搭方案：
   - **ASR**：阿里云百炼 `fun-asr-realtime`（`wss://maas.qianwenaiapi.com/api-ws/v1/inference`），P50 首字返回 `404ms`、定稿 `216ms`，中英混杂与专有名词识别准确且支持传对话上下文纠偏。
   - **TTS**：火山引擎 `seed-tts-2.0`（`wss://openspeech.bytedance.com/api/v3/plan/tts/bidirection`），首版默认音色为小何 2.0（`zh_female_xiaohe_uranus_bigtts`）；支持单 WebSocket 长连接复用与原生 `CancelSession` 软打断，复用首包 P50 `361ms`、合成实时率 RTF `0.201`（约 5× 实时）。
3. **传输隔离与安全边界**：Nginx 新增独立 `location = /api/client/v1/voice` 放行 `Upgrade`/`Connection` 与 `Authorization`；`shared-web` 复核设备 Bearer 令牌后直接通过 Unix Socket 透明隧道转发至账号后端 `/api/voice`，账号改密、停用或设备吊销时即时断开活跃语音连接。单账号同时仅允许 1 路活跃语音会话，避免多端争抢与 1.6 GB VPS 内存波动。
4. **凭据配置与零重型依赖**：首版语音凭据、默认供应商与音色通过 VPS 环境文件（`/etc/personal-assistant/voice.env`）加载，不进仓库与备份；VPS 严禁本地部署语音模型或重型转码（无 `ffmpeg`），端云统一 16kHz 16-bit mono PCM 直通。

## Considered Options

- **端到端实时语音模型（Qwen-Omni-Realtime / 豆包 Realtime）**：延迟更低（~300–600ms）且原生感知语气，但绕开 Pi 主循环，长期记忆、工具调用、模型策略和对话历史同步需额外桥接层，复杂度与成本显著高于个人助理当前收益。
- **全火山引擎或全阿里云单一供应商**：全火山端到端语音侧 P50 更低（`512ms` vs 混搭 `577ms`），但英文科技词识别弱于阿里云；全阿里云维护单一 Key，但 TTS 首包慢 ~200ms 且 RTF 慢 2 倍。混搭方案经接口抽象后仍可随时通过环境变量回退为任一单厂商。
- **首版支持浏览器 Web 端语音通话**：移动端浏览器缺乏可靠的系统通话级硬件 AEC，扬声器播报极易回灌麦克风引发误打断，故首版聚焦原生 Android（`VOICE_COMMUNICATION`）落地。

## Consequences

- 服务端需对助理流式回复做轻量 TTS 文本清洗（去 Markdown 符号、跳过长代码块/公式/URL 并给出简短提示）和按标点分句，确保原始聊天记录保留完整格式而播报自然。
- Android 端需在最小 Kotlin 原生层封装 `AudioRecord`（`VOICE_COMMUNICATION` + 硬件 `AcousticEchoCanceler` / `NoiseSuppressor`）与 `AudioTrack`（`USAGE_VOICE_COMMUNICATION` + 即时 flush 队列），并通过本地 VAD 与服务端打断协同实现低延迟 Barge-in。
- 后续若需在网页端动态修改语音 Key 或音色，可将环境文件配置平滑演进至 `/admin` 管理后台。
