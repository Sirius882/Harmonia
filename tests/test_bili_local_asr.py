import contextlib
import importlib.util
import io
import os
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("bili_local_asr", Path(__file__).resolve().parents[1] / "scripts/bili-local-asr.py")
adapter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(adapter)


class LocalAsrTests(unittest.TestCase):
    def test_timestamps_and_multiline_text(self):
        text = "1\n00:01:02,345 --> 00:01:04,500\n第一句\n第二行\n\n2\n00:01:05,000 --> 00:01:07,000\n最后一句\n"
        result = adapter.srt_segments(text)
        self.assertEqual(len(result), 2)
        self.assertEqual(result[0], {"start": 62.345, "end": 64.5, "text": "第一句\n第二行"})
        self.assertEqual(result[1]["end"], 67)
        self.assertEqual(adapter.srt_segments(""), [])
        for invalid in ["broken", "1\n00:00:05,000 --> 00:00:01,000\n反向"]:
            with self.assertRaises(ValueError):
                adapter.srt_segments(invalid)

    def test_original_entry_runs_in_isolated_cache_and_preserves_json_stdout(self):
        with tempfile.TemporaryDirectory(dir=os.environ["ASR_TEST_CACHE"]) as temporary:
            root = Path(temporary)
            source = root / "音频 with $ quote.wav"
            source.write_bytes(b"audio-fixture")
            entry = root / "main.py"
            entry.write_text('''import sys
from pathlib import Path
audio = Path(sys.argv[1])
print("original-script-progress")
audio.with_suffix(".txt").write_text("你好", encoding="utf-8")
audio.with_suffix(".srt").write_text("1\\n00:00:01,200 --> 00:00:03,400\\n你好\\n", encoding="utf-8")
''', encoding="utf-8")
            stdout, stderr = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                result = adapter.transcribe(source, entry)
            self.assertEqual(result["text"], "你好")
            self.assertEqual(result["segments"][0]["start"], 1.2)
            self.assertFalse(result["vad"]["ok"], "No VAD measurement may be invented")
            self.assertEqual(stdout.getvalue(), "")
            self.assertIn("original-script-progress", stderr.getvalue())
            self.assertEqual(source.read_bytes(), b"audio-fixture")
            self.assertEqual(sorted(file.name for file in root.iterdir()), sorted([source.name, entry.name]))

    def test_failure_never_returns_partial_text_or_reuses_stale_sidecars(self):
        with tempfile.TemporaryDirectory(dir=os.environ["ASR_TEST_CACHE"]) as temporary:
            root = Path(temporary)
            source = root / "input.wav"
            source.write_bytes(b"fixture")
            source.with_suffix(".txt").write_text("old result", encoding="utf-8")
            entry = root / "failed.py"
            entry.write_text('''import sys
from pathlib import Path
Path(sys.argv[1]).with_suffix(".txt").write_text("partial", encoding="utf-8")
raise RuntimeError("model failed")
''', encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "model failed"):
                adapter.transcribe(source, entry)
            self.assertEqual(source.with_suffix(".txt").read_text(encoding="utf-8"), "old result")
            self.assertFalse(list(root.glob("local-asr-*")))

    def test_completed_text_survives_a_reversed_timeline_without_invented_times(self):
        with tempfile.TemporaryDirectory(dir=os.environ["ASR_TEST_CACHE"]) as temporary:
            root = Path(temporary)
            source = root / "input.wav"
            source.write_bytes(b"fixture")
            entry = root / "main.py"
            entry.write_text('''import sys
from pathlib import Path
audio = Path(sys.argv[1])
audio.with_suffix(".txt").write_text("完整文字", encoding="utf-8")
audio.with_suffix(".srt").write_text("1\\n00:00:05,000 --> 00:00:01,000\\n完整文字\\n", encoding="utf-8")
''', encoding="utf-8")
            result = adapter.transcribe(source, entry)
            self.assertTrue(result["text"].endswith("完整文字"))
            self.assertIn("省略不可靠时间轴", result["text"])
            self.assertEqual(result["segments"], [])
            self.assertFalse(result["vad"]["ok"])


if __name__ == "__main__":
    unittest.main()
