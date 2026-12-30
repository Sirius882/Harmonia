"""Adapt the existing local ASR main.py to bili-watch's JSON/segment protocol."""
import argparse
import contextlib
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import sys
import tempfile

ENTRY = Path(r"C:\1Programmes\ASR\main.py")


def srt_segments(text):
    pattern = r"(?m)^\d+\s*\n(\d+):(\d+):(\d+),(\d+) --> (\d+):(\d+):(\d+),(\d+)\s*\n(.*?)(?=\n\s*\n|\Z)"
    segments = []
    for match in re.finditer(pattern, text.strip(), re.S):
        values = [int(value) for value in match.groups()[:8]]
        seconds = lambda h, m, s, ms: h * 3600 + m * 60 + s + ms / 1000
        start, end = seconds(*values[:4]), seconds(*values[4:])
        if end < start:
            raise ValueError("ASR returned a reversed timestamp")
        segments.append({"start": start, "end": end, "text": match[9].strip()})
    if text.strip() and not segments:
        raise ValueError("ASR returned an invalid SRT file")
    return segments


def transcribe(source, entry=ENTRY):
    # main.py writes beside its input. Isolate each call so old/partial sidecars cannot become a successful result.
    with tempfile.TemporaryDirectory(prefix="local-asr-", dir=source.parent) as temporary:
        audio = Path(temporary) / ("audio" + source.suffix)
        shutil.copyfile(source, audio)
        previous = sys.argv
        try:
            sys.argv = [str(entry), str(audio)]
            with contextlib.redirect_stdout(sys.stderr):
                runpy.run_path(str(entry), run_name="__main__")
        finally:
            sys.argv = previous
        text = audio.with_suffix(".txt").read_text(encoding="utf-8").strip()
        timing_warning = None
        try:
            segments = srt_segments(audio.with_suffix(".srt").read_text(encoding="utf-8"))
        except ValueError as error:
            if str(error) != "ASR returned a reversed timestamp" or not text:
                raise
            segments = []
            timing_warning = "本地ASR出现反向时间戳，已省略不可靠时间轴；以下为完整机器转写文字。"
        if text and not segments and not timing_warning:
            raise ValueError("ASR text has no timestamp segments")
        return {"text": f"[{timing_warning}]\n{text}" if timing_warning else text,
                "segments": segments, "vad": {"ok": False, "sec": 0, "n": -1}, "language": "zh"}


def _load_idle_module():
    script_dir = str(Path(__file__).resolve().parent)
    if script_dir not in sys.path:
        sys.path.insert(0, script_dir)
    import hardware_idle
    return hardware_idle


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("src", nargs="?")
    parser.add_argument("-o", "--out")
    parser.add_argument("--model")  # The existing main.py owns model selection.
    parser.add_argument("--device", default="auto", choices=["auto", "cpu", "cuda"])
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--probe-gpu", action="store_true")
    parser.add_argument("--idle-config")
    parser.add_argument("--idle-samples", type=int)
    args = parser.parse_args()
    if not args.probe_gpu:
        if not args.src or not Path(args.src).is_file():
            raise ValueError("Audio input is missing")
        idle_mod = _load_idle_module()
        with idle_mod.asr_mutex() as acquired:
            if not acquired:
                print("[asr-busy] 另一个本机 ASR 转写任务正在运行，请等待其结束后再试。", file=sys.stderr, flush=True)
                return 2
            idle_status = idle_mod.check_idle(
                args.idle_config,
                require_gpu=(args.device != "cpu"),
                samples=args.idle_samples,
            )
            if not idle_status["idle"]:
                print(f"[asr-busy] {idle_status['summary']}", file=sys.stderr, flush=True)
                return 2
            return _run_transcribe(args)
    return _run_transcribe(args)


def _run_transcribe(args):
    if args.device == "cpu":
        os.environ["HIP_VISIBLE_DEVICES"] = "-1"
        os.environ["CUDA_VISIBLE_DEVICES"] = "-1"
    import torch
    import transformers  # Verify the same runtime required by main.py.
    ready = torch.cuda.is_available()
    if ready:
        torch.ones(1, device="cuda:0").add_(1)
        torch.cuda.synchronize()
    device = torch.cuda.get_device_name(0) if ready else "CPU"
    backend = ("ROCm" if torch.version.hip else "CUDA") if ready else "CPU"
    if args.probe_gpu:
        print(json.dumps({"deviceCount": torch.cuda.device_count(), "dllReady": ready, "cudaLibs": False,
                          "environmentReady": ENTRY.is_file(), "deviceName": device, "backend": backend,
                          "note": f"{backend}: {device}; PyTorch {torch.__version__}"}, ensure_ascii=False))
        return 0
    if not args.src or not Path(args.src).is_file():
        raise ValueError("Audio input is missing")
    print(f"[asr] local main.py; backend={backend}; device={device}", file=sys.stderr, flush=True)
    result = transcribe(Path(args.src).resolve())
    result.update({"backend": backend, "device": device})
    if args.json:
        print(json.dumps(result, ensure_ascii=False))
    elif args.out:
        Path(args.out).write_text(result["text"] + "\n", encoding="utf-8")
    else:
        print(result["text"])
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:
        print(f"[asr] Local ASR failed: {error}", file=sys.stderr, flush=True)
        sys.exit(1)
