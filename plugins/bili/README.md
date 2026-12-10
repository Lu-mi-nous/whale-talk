# B 站插件（bili）

搜视频、取歌、看画面与字幕/ASR、潜水时自己刷视频、跨群共享的观看记忆。

## 目录

| 文件 | 作用 |
| --- | --- |
| `manifest.json` | 插件声明：id / 配置路径 `socialV2.bili` / 权限 / 控制台卡片 |
| `index.js` | 暴露 lib 能力 + 启动日志 + 控制台卡片（配置状态、记忆文件） |
| `lib/bili.js` | B 站 API：取视频信息、字幕、热门/排行、取流、抽帧、观看记忆 |
| `lib/bili-auth.js` | 登录态加载、搜索（`-412` 的根因是没带 Cookie） |
| `lib/bili-browse.js` | 自主刷候选打分、观看深度、提示词、扫尾判定 |
| `lib/music.js`、`lib/music-sources.js`、`lib/music-audio.js` | 取歌会话、精确分 P 候选与音轨提取 |
| `lib/vidlens.js` | 调用 VidLens 插件工作进程并读取带时间码的拼图、台词和声音事件 |
| `config.reference.js` | 配置字段清单（可读版） |

## 谁在用它

- 核心网关 `src/bili-api.js`：动态装载本插件并转发。插件缺失时降级——
  同步函数返回安全空值、异步函数抛明确错误，桥接照常启动；
- `src/bili-bootstrap.js`（启动装配，仍在核心）：读凭据、建观看记忆、装 ASR、注册自主刷调度；
  插件缺失时只记一行日志并跳过；
- `src/pipeline/bili-runtime.js` / `bili-sharing.js`（编排，仍在核心）：自主刷流程、落脚群选择；
- MCP 工具 `qq_bili_search` / `qq_bili_music` / `qq_watch_bili` / `qq_bili_memory` / `qq_bili_record` 走 HTTP 调桥接；
- 控制台 14 卡。

## 取歌

`取歌 歌手 歌名` 搜索候选，也支持 `搜索歌曲`、BV/av 号、B 站视频链接和 `b23.tv` 短链。由发起人在当前会话 90 秒内回复 `1` 听歌或 `1 下载` 拿 M4A。回复 `取消` 清掉本次候选。以 `下载歌曲` 或 `下载` 发起查询时，回复序号直接下载。

私聊、@ 机器人或引用机器人时，也可说「唱个……」「来一首……」「放首……」。机器人会按歌名或歌词搜索 B 站，找到唯一同名条目或链接指定的单个分 P 时直接发送音轨，其他情况保留候选供选择。

会话达到 Token 上限后，直接取歌和确认候选仍可使用。手动停用群聊时，取歌也会停用。

关键词检索每个视频列出首个分 P，直接传视频链接可查看前 10 个分 P。使用带 `?p=` 的链接可指定任意有效分 P。发送使用候选保存的 BV 和 CID。CDN 失败时可换同一音轨的备用地址。QQ 状态不明时提示检查聊天记录。

`socialV2.bili.enabled` 控制整个 B 站插件。`socialV2.tools.biliMusic` 控制模型的 `qq_bili_music` 工具。模型播放需要本次搜索返回的候选编号和会话令牌，文件投递由群友确认。取歌提取的 B 站音轨由 FFmpeg 先测量再归一，目标为 −13.7 LUFS。处理完即清理临时音频。

## 配置（`config.json` → `socialV2.bili`）

```jsonc
{
  "enabled": true,
  "authFile": "state/bili-auth.json",
  "memory": { "file": "state/bili-memory.json", "maxItems": 2000 },
  "asr": { "enabled": true, "model": "", "cpuThreads": 4, "timeoutMs": 120000 },
  "selfBrowsing": {
    "enabled": true,
    "dailyBudgetSec": 7200,
    "minIntervalMs": 300000,
    "maxIntervalMs": 600000,
    "maxSecondsPerVideo": 240,
    "framesPerSecond": 1,
    "maxFramesTotal": 120,
    "onlyWhenDiving": true
  }
}
```

- 字幕接口必须登录才返回内容（不登录时 `code=0` 但 `subtitles` 为空，容易误判“没字幕”）；
- 没有字幕时才请求本地转写。faster-whisper 由实际请求启动，连续请求共用进程，空闲 5 分钟后退出。
- 观看记忆是**全局一份**，跨群共享；“喜欢/不喜欢”用帧数表达，不是真的等时长。

## VidLens 优先观看

群友分享和自主刷都使用同一个观看入口。默认由桥接下载一次 B 站片段，再交给本机 VidLens 工作进程提取时间码拼图、声音事件和可用台词，未安装、超时或返回错误时使用原有的抽帧、B 站字幕和 Whisper。

- 运行目录为 `state/vidlens`。在 `dsh-vidlens` 子目录放置上游插件，创建 `venv` 并安装 `vidlens-mcp[audioevents,whisper]==1.8.0`。使用上游 `tools/fetch_sound_model.py --dir state/vidlens/audio-tagging/ced-mini` 安装 CED-mini。
- 有可复用的本地 Whisper 模型时，VidLens 尝试转写。`socialV2.bili.vidlens.enabled=false` 可以直接使用原方案。`socialV2.bili.vidlens.timeoutMs` 默认 100000 毫秒。

## 禁用

`socialV2.bili.enabled=false`（控制台 14 卡或配置文件）；或整个删掉 `plugins/bili/`，
此时网关降级、桥接启动不受影响。
