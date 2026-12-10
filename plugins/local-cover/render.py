# Adapted from the locally installed AstrBot plugin astrbot_plugin_local_cover 0.1.7.
import argparse
import math
import os
import runpy
import subprocess
import sys
from pathlib import Path

SEED_SOURCE = "seed-vc-51383efd921027683c89e5348211d93ff12ac2a8"
FFMPEG = (os.environ.get("QQB_COVER_FFMPEG", "ffmpeg"), "-hide_banner", "-loglevel", "error", "-nostdin", "-y")


def mix_cover(backing: Path, vocals: Path, output: Path, backing_percent: int) -> None:
    """Balance the converted vocals with the original backing track.

    Args:
        backing: Instrumental stem from Demucs.
        vocals: Converted vocal stem from Seed-VC.
        output: Destination for the mixed voice WAV or preview MP3.
        backing_percent: Configured backing level from 0 to 100.

    Raises:
        subprocess.CalledProcessError: FFmpeg cannot mix or encode the stems.
    """
    import numpy as np
    import soundfile as sf

    powers = []
    for stem in (backing, vocals):
        audio, sample_rate = sf.read(stem, dtype="float32", always_2d=True)
        window = min(sample_rate // 5, len(audio)) or 1
        frames = audio[: len(audio) // window * window].reshape(
            -1, window, audio.shape[1]
        )
        powers.append(np.mean(frames**2, axis=(1, 2)))
    backing_power, vocal_power = powers
    windows = min(len(backing_power), len(vocal_power))
    backing_power, vocal_power = backing_power[:windows], vocal_power[:windows]
    peak_vocal_power = vocal_power.max(initial=0)
    vocal_gain = 1.0
    if peak_vocal_power > 1e-6:
        # Compare both stems during vocal phrases so instrumental intros do not drive gain.
        active = vocal_power >= peak_vocal_power * 0.04
        ratio = math.sqrt(backing_power[active].mean() / vocal_power[active].mean())
        vocal_gain = min(8.0, max(1.0, ratio))

    print(f"Mixing with {20 * math.log10(vocal_gain):.1f} dB vocal gain.", flush=True)
    mix = (
        f"[0:a][1:a]amix=inputs=2:duration=first:weights='{backing_percent / 100} {vocal_gain}':normalize=0,"
        "alimiter=limit=0.84:level=0:latency=1"
    )
    voice_output = output.suffix.lower() == ".wav"
    if voice_output:
        mix += ",aresample=24000:filter_size=64:cutoff=0.97"
    encoding = (
        ("-ar", "24000", "-ac", "1", "-codec:a", "pcm_s16le")
        if voice_output
        else ("-ar", "44100", "-ac", "2", "-codec:a", "libmp3lame", "-b:a", "160k")
    )
    subprocess.run(
        [
            *FFMPEG,
            "-i",
            str(backing),
            "-i",
            str(vocals),
            "-filter_complex",
            mix,
            *encoding,
            str(output),
        ],
        check=True,
    )


def main() -> None:
    """Render a Bilibili audio excerpt with local models.

    Raises:
        RuntimeError: The requested device or audio output is unavailable.
        subprocess.CalledProcessError: FFmpeg cannot decode or mix the audio.
    """
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("reference", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--start", type=float, default=0)
    parser.add_argument("--seconds", type=float, default=24)
    parser.add_argument("--device", choices=("auto", "cuda", "cpu"), default="auto")
    parser.add_argument("--steps", type=int, default=30)
    parser.add_argument("--backing", type=int, default=70)
    args = parser.parse_args()

    runtime = Path.cwd()
    local_paths = {
        "TORCH_HOME": "cache/torch",
        "HF_HOME": "cache/huggingface",
        "HF_HUB_CACHE": "checkpoints/hf_cache",
        "HF_XET_CACHE": "cache/huggingface/xet",
        "XDG_CACHE_HOME": "cache",
        "CUDA_CACHE_PATH": "cache/cuda",
        "NUMBA_CACHE_DIR": "cache/numba",
        "MPLCONFIGDIR": "cache/matplotlib",
        "TEMP": "temp",
        "TMP": "temp",
        "TMPDIR": "temp",
    }
    for variable, relative_path in local_paths.items():
        path = runtime / relative_path
        path.mkdir(parents=True, exist_ok=True)
        os.environ[variable] = str(path)
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    os.environ["OMP_NUM_THREADS"] = "4"
    os.environ["MKL_NUM_THREADS"] = "4"
    if args.device == "cpu":
        os.environ["CUDA_VISIBLE_DEVICES"] = "-1"

    import torch
    from demucs.separate import main as separate

    device = "cuda" if torch.cuda.is_available() else "cpu"
    if args.device == "cuda" and device != "cuda":
        raise RuntimeError("CUDA is unavailable.")

    work_dir = args.output.parent
    clip = work_dir / "source.wav"
    split_dir = work_dir / "stems"
    converted_dir = work_dir / "converted"
    print(f"Separating audio on {device}.", flush=True)
    subprocess.run(
        [
            *FFMPEG,
            "-protocol_whitelist",
            "file,pipe",
            "-ss",
            str(args.start),
            "-i",
            str(args.source),
            *(["-t", str(args.seconds)] if args.seconds > 0 else []),
            "-vn",
            "-ar",
            "44100",
            "-ac",
            "2",
            str(clip),
        ],
        check=True,
    )
    separate(
        [
            "-n",
            "htdemucs",
            "--two-stems",
            "vocals",
            "--segment",
            "5",
            "--shifts",
            "0",
            "-d",
            device,
            "-o",
            str(split_dir),
            str(clip),
        ]
    )
    stems = split_dir / "htdemucs" / clip.stem
    if device == "cuda":
        torch.cuda.empty_cache()

    print(f"Converting vocals on {device}.", flush=True)
    seed_path = runtime / SEED_SOURCE / "inference.py"
    sys.path.insert(0, str(seed_path.parent))
    seed = runpy.run_path(str(seed_path))
    seed["main"](
        argparse.Namespace(
            source=str(stems / "vocals.wav"),
            target=str(args.reference),
            output=str(converted_dir),
            diffusion_steps=args.steps,
            length_adjust=1.0,
            inference_cfg_rate=0.7,
            f0_condition=True,
            auto_f0_adjust=False,
            semi_tone_shift=0,
            checkpoint=None,
            config=None,
            fp16=device == "cuda",
        )
    )
    vocals = next(converted_dir.glob("vc_*.wav"), None)
    if vocals is None or vocals.stat().st_size <= 44:
        raise RuntimeError("Seed-VC did not produce usable vocals.")

    mix_cover(stems / "no_vocals.wav", vocals, args.output, args.backing)


if __name__ == "__main__":
    main()
