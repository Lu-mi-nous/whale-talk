# 语音合成

由 `src/plugins/host.js` 加载，配置路径 `socialV2.tts`。

- `index.js`：连接 CosyVoice3 或启动 GPT-SoVITS，管理概率转语音和发送
- `manifest.json`：插件 id/版本/权限/配置路径
- `config.reference.js`：配置字段可读清单

关闭 `socialV2.tts.enabled` 时插件不创建引擎，桥接只发文字；插件加载失败也不会影响核心启动。

新配置的 `provider` 为 `cosyvoice3`，连接 `cosyVoiceUrl` 指定的本机服务。旧安装可选 `sovits`。控制台「语音合成」可以保存引擎、地址、超时和语气策略，更换引擎或地址后重启桥接。

Windows 项目内的 CosyVoice3 部署由桥接按需启动。主动发语音、抽中的自动语音和控制台试听都能触发加载，空闲 5 分钟后进程退出。语音超时覆盖排队、加载和合成。手动启动的本机服务可独立运行，桥接探测到后会连接它。

`qq_send_voice` 和自动转语音的发送工具共用读法参数。在 CosyVoice3 的模型选择模式下，聊天模型可以用 `voice.instruction` 说明整句口吻、停顿和句尾变化，用 `voice.speed` 选择整句语速。需要重读时，`voice.emphasis` 可列一至两个在台词里各出现一次的词或短语。本机语音服务在合成时给原词加重音标记。普通短句可以省略这些参数。固定模式沿用控制台的语气和语速。修改 MCP 工具参数后需要重启 DSH。

抽中自动语音后，模型模式会检查同一次 `qq_send_message` 的 `voice`。缺少语气或重读位置时，桥接用 `socialV2.contextMemory` 中配置的模型网关，根据台词、同会话最近四条消息和所回消息补齐读法。平直的短句可以由模型选择不特别重读。请求超时或读法无效时，桥接按原文发文字。每次补选读法的用量记在控制台「自动语音读法」下。
