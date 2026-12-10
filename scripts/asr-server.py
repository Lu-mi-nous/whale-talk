#!/usr/bin/env python
# 按需启动的 ASR 服务：加载 faster-whisper 后逐行接收音频路径、输出 JSON。
#
# 由 src/asr.js 通过 stdin/stdout 驱动（每行一个音频路径 → 每行一个 JSON 结果）。
#
# 桥接在首次转写时启动进程，连续请求共用已加载的模型。
#
# 与 Node 侧的约定：
#   - 启动成功后必须往 stderr 打一行 `READY {"loadSec": 7.2, "model": "..."}`
#     （Node 侧靠这行判断"模型真的加载完了"，而不是猜时间）
#   - stdout **只**输出结果 JSON（每行一个），便于按行解析
#   - 收到 `__quit__` 或 stdin EOF 就退出
#
# 容错：单条识别失败只回 {"error": "..."}，不退出进程——
# 一个坏音频不该让整个引擎垮掉（Node 侧会因为退出而进入退避重试）。
import sys
import os
import json
import time


def main():
    if len(sys.argv) < 2:
        sys.stderr.write("usage: asr-server.py <model-path-or-name> [cpu_threads]\n")
        sys.exit(2)
    model_spec = sys.argv[1]
    cpu_threads = int(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2].isdigit() else 8

    t0 = time.time()
    try:
        from faster_whisper import WhisperModel
    except Exception as e:  # noqa: BLE001
        sys.stderr.write(f"FATAL import faster_whisper: {e}\n")
        sys.exit(3)

    try:
        # compute_type=int8：CPU 上速度/内存最平衡；实测中文识别质量与 float32 无差别
        model = WhisperModel(model_spec, device="cpu", compute_type="int8",
                             cpu_threads=cpu_threads)
    except Exception as e:  # noqa: BLE001
        sys.stderr.write(f"FATAL load model: {e}\n")
        sys.exit(4)

    load_sec = round(time.time() - t0, 1)
    sys.stderr.write("READY " + json.dumps({"loadSec": load_sec, "model": os.path.basename(model_spec.rstrip("/\\")) or model_spec}) + "\n")
    sys.stderr.flush()

    for line in sys.stdin:
        stem = line.strip()
        if not stem:
            continue
        if stem == "__quit__":
            break
        if not os.path.exists(stem):
            print(json.dumps({"error": "audio file not found"}, ensure_ascii=False), flush=True)
            continue
        t1 = time.time()
        try:
            # beam_size=1：贪心解码，速度优先。实测质量足够（中英文都能正确转写）。
            # vad_filter：先做语音活动检测，跳过静音段——视频前几秒常是纯音乐/静音，
            # 不裁剪会让模型把静音"听成"幻觉文本。
            segments, info = model.transcribe(
                stem, beam_size=1, vad_filter=True,
                vad_parameters={"min_silence_duration_ms": 500}
            )
            text = " ".join(s.text.strip() for s in segments).strip()
            print(json.dumps({
                "text": text,
                "lang": getattr(info, "language", "") or "",
                "asrSec": round(time.time() - t1, 1)
            }, ensure_ascii=False), flush=True)
        except Exception as e:  # noqa: BLE001
            # 单个文件出错不退出：Node 侧收到 error 会降级，但引擎继续可用
            print(json.dumps({"error": str(e)[:300]}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
