import asyncio
from datetime import datetime, timedelta
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "scripts"
UPSTREAM = ROOT / "vendor" / "bilibili-ai-bot-native"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))
if str(UPSTREAM) not in sys.path:
    sys.path.insert(0, str(UPSTREAM))

import hardware_idle
from bilibot_outing_gate import OutingGate
from core.lifecycle.activities import ActivityRuns, ActivityState
from core.lifecycle.day import SleepWindow
from core.lifecycle.scheduler import AWAKE, Scheduler

asr_spec = importlib.util.spec_from_file_location("bili_local_asr_gate", SCRIPTS / "bili-local-asr.py")
bili_local_asr = importlib.util.module_from_spec(asr_spec)
asr_spec.loader.exec_module(bili_local_asr)


class HardwareIdleTests(unittest.TestCase):
    def test_load_policy_validates_and_defaults(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing = Path(tmp) / "missing.json"
            self.assertEqual(hardware_idle.load_policy(missing), hardware_idle.DEFAULT_POLICY)

            cfg = Path(tmp) / "asr-idle.json"
            cfg.write_text(json.dumps({"maxCpuPercent": 42, "bilibotConfirmChecks": 3}), encoding="utf-8")
            loaded = hardware_idle.load_policy(cfg)
            self.assertEqual(loaded["maxCpuPercent"], 42.0)
            self.assertEqual(loaded["bilibotConfirmChecks"], 3)
            self.assertEqual(loaded["maxGpuPercent"], hardware_idle.DEFAULT_POLICY["maxGpuPercent"])

            cfg.write_text(json.dumps({"maxGpuPercent": 150}), encoding="utf-8")
            with self.assertRaises(ValueError):
                hardware_idle.load_policy(cfg)

            cfg.write_text(json.dumps({"enabled": "yes"}), encoding="utf-8")
            with self.assertRaises(ValueError):
                hardware_idle.load_policy(cfg)

    def test_select_gpu_metrics_prefers_primary_discrete_adapter_and_max_engine(self):
        adapters = [
            {"name": "AMD Radeon RX 9070 XT", "luid": "luid_0x00000000_0x00013a7a", "totalVramBytes": 16 * 1024**3},
            {"name": "AMD Radeon(TM) Graphics", "luid": "luid_0x00000000_0x00015e9f", "totalVramBytes": 512 * 1024**2},
            {"name": "AMD Radeon RX 9070 XT", "luid": "luid_0x00000000_0x0001f266", "totalVramBytes": 16 * 1024**3},
        ]
        vram_rows = [
            ("luid_0x00000000_0x00013A7A_phys_0", 4 * 1024**3),
            ("luid_0x00000000_0x00015E9F_phys_0", 64 * 1024**2),
        ]
        engine_rows = [
            ("pid_100_luid_0x00000000_0x00013A7A_phys_0_eng_0_engtype_3D", 12.5),
            ("pid_200_luid_0x00000000_0x00013A7A_phys_0_eng_0_engtype_3D", 30.0),
            ("pid_300_luid_0x00000000_0x00013A7A_phys_0_eng_2_engtype_Compute", 10.0),
            ("pid_400_luid_0x00000000_0x00015E9F_phys_0_eng_0_engtype_3D", 95.0),
        ]
        metrics = hardware_idle.select_gpu_metrics(adapters, vram_rows, engine_rows)
        self.assertEqual(metrics["gpuName"], "AMD Radeon RX 9070 XT")
        self.assertEqual(metrics["gpuPercent"], 42.5)
        self.assertEqual(metrics["vramPercent"], 25.0)
        self.assertEqual(metrics["freeVramGb"], 12.0)

        with self.assertRaises(RuntimeError):
            hardware_idle.select_gpu_metrics(adapters, [], [])

    def test_check_idle_consecutive_samples_and_fail_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = Path(tmp) / "asr-idle.json"
            cfg.write_text(json.dumps({
                "enabled": True, "maxCpuPercent": 30, "maxRamPercent": 85, "minFreeRamGb": 4.0,
                "maxGpuPercent": 25, "maxVramPercent": 70, "minFreeVramGb": 4.5,
                "sampleSeconds": 0.2, "asrConfirmSamples": 2,
            }), encoding="utf-8")
            idle_sample = {"cpuPercent": 5.0, "ramPercent": 60.0, "totalRamGb": 24.0, "freeRamGb": 9.6,
                           "gpuPercent": 3.0, "vramPercent": 25.0, "totalVramGb": 16.0, "freeVramGb": 12.0}
            busy_sample = {**idle_sample, "gpuPercent": 82.0}

            calls = []
            def flaky(sample_seconds, require_gpu):
                calls.append(require_gpu)
                return idle_sample if len(calls) == 1 else busy_sample

            res = hardware_idle.check_idle(cfg, collector=flaky)
            self.assertFalse(res["idle"])
            self.assertEqual(len(calls), 2)
            self.assertTrue(any("GPU 占用" in r for r in res["reasons"]))

            res_ok = hardware_idle.check_idle(cfg, collector=lambda **_: idle_sample)
            self.assertTrue(res_ok["idle"])
            self.assertEqual(res_ok["samplesChecked"], 2)

            def boom(**_):
                raise RuntimeError("pdh failed")

            res_err = hardware_idle.check_idle(cfg, collector=boom)
            self.assertFalse(res_err["idle"])
            self.assertIn("无法确认硬件空闲状态", res_err["summary"])

            cfg.write_text("{bad json", encoding="utf-8")
            res_bad = hardware_idle.check_idle(cfg, collector=lambda **_: idle_sample)
            self.assertFalse(res_bad["idle"])
            self.assertIn("无法读取硬件空闲配置", res_bad["summary"])

            cfg.write_text(json.dumps({"enabled": False}), encoding="utf-8")
            res_off = hardware_idle.check_idle(cfg, collector=boom)
            self.assertTrue(res_off["idle"])
            self.assertFalse(res_off["enabled"])

    def test_asr_mutex_excludes_concurrent_windows_holder(self):
        if os.name != "nt":
            self.skipTest("Windows mutex only")
        name = f"Local\\HarmoniaTestAsr_{os.getpid()}"
        with hardware_idle.asr_mutex(name) as first:
            self.assertTrue(first)
            other = []

            def try_acquire():
                with hardware_idle.asr_mutex(name) as second:
                    other.append(second)

            worker = threading.Thread(target=try_acquire)
            worker.start()
            worker.join(timeout=5)
            self.assertEqual(other, [False])
        with hardware_idle.asr_mutex(name) as third:
            self.assertTrue(third)

    def test_bili_local_asr_returns_exit_2_without_importing_torch_when_busy(self):
        with tempfile.TemporaryDirectory() as tmp:
            audio = Path(tmp) / "clip.wav"
            audio.write_bytes(b"fixture")
            argv = ["bili-local-asr.py", str(audio), "--json"]
            with patch.object(sys, "argv", argv), \
                 patch.object(hardware_idle, "check_idle", return_value={"idle": False, "summary": "硬件繁忙：GPU 90%"}), \
                 patch.object(bili_local_asr, "_run_transcribe", side_effect=AssertionError("must not load torch")):
                code = bili_local_asr.main()
            self.assertEqual(code, 2)


class _DummyBranch:
    phase = AWAKE

    def __init__(self, kind, slots, ran):
        self.kind = kind
        self._slots = slots
        self._ran = ran

    def enabled(self):
        return True

    def plan(self, day, now):
        return list(self._slots)

    async def run(self, day, slot):
        self._ran.append((day, self.kind, slot))


class OutingGateTests(unittest.IsolatedAsyncioTestCase):
    def _make_scheduler(self, slots_by_kind, ran):
        runs = ActivityRuns(sqlite3.connect(":memory:"))
        scheduler = Scheduler(runs, lambda: SleepWindow(23, 7), grace_minutes=5)
        for kind, slots in slots_by_kind.items():
            scheduler.register(_DummyBranch(kind, slots, ran))
        return scheduler, runs

    async def test_busy_defers_past_grace_and_waits_for_confirmed_idle(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "outing-defer.json"
            ran = []
            scheduler, runs = self._make_scheduler({"proactive": ["14:00"]}, ran)
            now_ts = [1000.0]
            verdicts = []
            probe_calls = []

            def fake_idle():
                probe_calls.append(now_ts[0])
                return verdicts.pop(0)

            gate = OutingGate(
                state_file,
                idle_check=fake_idle,
                policy_loader=lambda: {"bilibotRecheckSeconds": 60, "bilibotConfirmChecks": 2},
                clock=lambda: now_ts[0],
            )
            base = datetime(2026, 12, 30, 14, 0, 0)

            # 14:00 busy -> deferred, not run, not skipped.
            verdicts.append({"idle": False, "summary": "GPU 90%"})
            await gate.tick_scheduler(scheduler, base)
            await asyncio.sleep(0)
            self.assertEqual(ran, [])
            self.assertEqual(runs.runs("2026-12-30", "proactive")[0].state, ActivityState.PLANNED)
            self.assertEqual(len(gate.snapshot()), 1)

            # 14:00:30 before recheckSeconds -> no extra probe.
            now_ts[0] = 1030.0
            await gate.tick_scheduler(scheduler, base + timedelta(seconds=30))
            self.assertEqual(len(probe_calls), 1)

            # 14:07 past 5-min grace window -> still NOT skipped, probes once -> idle (1/2 confirming).
            now_ts[0] = 1420.0
            verdicts.append({"idle": True, "summary": "GPU 2%"})
            await gate.tick_scheduler(scheduler, base + timedelta(minutes=7))
            await asyncio.sleep(0)
            self.assertEqual(ran, [])
            self.assertEqual(runs.runs("2026-12-30", "proactive")[0].state, ActivityState.PLANNED)
            self.assertEqual(gate.snapshot()[0]["state"], "confirming")
            self.assertEqual(gate.snapshot()[0]["consecutive_idle"], 1)

            # 14:08 busy spike -> resets back to waiting (0/2).
            now_ts[0] = 1480.0
            verdicts.append({"idle": False, "summary": "GPU 75%"})
            await gate.tick_scheduler(scheduler, base + timedelta(minutes=8))
            self.assertEqual(gate.snapshot()[0]["state"], "waiting")
            self.assertEqual(gate.snapshot()[0]["consecutive_idle"], 0)

            # 14:09 idle (1/2) -> reload OutingGate from disk to verify persistence!
            now_ts[0] = 1540.0
            verdicts.append({"idle": True, "summary": "GPU 1%"})
            await gate.tick_scheduler(scheduler, base + timedelta(minutes=9))
            reloaded = OutingGate(
                state_file,
                idle_check=fake_idle,
                policy_loader=lambda: {"bilibotRecheckSeconds": 60, "bilibotConfirmChecks": 2},
                clock=lambda: now_ts[0],
            )
            self.assertEqual(reloaded.snapshot()[0]["consecutive_idle"], 1)

            # 14:10 second consecutive idle (2/2) -> launches deferred 14:00 outing!
            now_ts[0] = 1600.0
            verdicts.append({"idle": True, "summary": "GPU 1%"})
            await reloaded.tick_scheduler(scheduler, base + timedelta(minutes=10))
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            self.assertEqual(ran, [("2026-12-30", "proactive", "14:00")])
            self.assertEqual(runs.runs("2026-12-30", "proactive")[0].state, ActivityState.DONE)
            self.assertEqual(reloaded.snapshot(), [])

    async def test_coalesces_slots_caches_probe_per_tick_and_clears_on_sleep(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "outing-defer.json"
            ran = []
            scheduler, runs = self._make_scheduler(
                {"proactive": ["14:00", "16:00"], "special_follow": ["14:00"]},
                ran,
            )
            now_ts = [2000.0]
            probes = 0

            def always_busy():
                nonlocal probes
                probes += 1
                return {"idle": False, "summary": "CPU 95%"}

            gate = OutingGate(
                state_file,
                idle_check=always_busy,
                policy_loader=lambda: {"bilibotRecheckSeconds": 60, "bilibotConfirmChecks": 2},
                clock=lambda: now_ts[0],
            )
            # Both proactive and special_follow are due at 14:00, but only one probe should run in the tick.
            await gate.tick_scheduler(scheduler, datetime(2026, 12, 30, 14, 0, 0))
            self.assertEqual(probes, 1)
            self.assertEqual(len(gate.snapshot()), 2)

            # At 16:00, proactive supersedes 14:00 into 16:00.
            now_ts[0] = 2030.0
            await gate.tick_scheduler(scheduler, datetime(2026, 12, 30, 16, 0, 0))
            proactive_runs = {r.slot: r.state for r in runs.runs("2026-12-30", "proactive")}
            self.assertEqual(proactive_runs["14:00"], ActivityState.SKIPPED)
            self.assertEqual(proactive_runs["16:00"], ActivityState.PLANNED)

            # Sleep window at 23:00 skips remaining deferred outings and clears state.
            now_ts[0] = 3000.0
            await gate.tick_scheduler(scheduler, datetime(2026, 12, 30, 23, 0, 0))
            self.assertEqual(gate.snapshot(), [])
            self.assertEqual(runs.runs("2026-12-30", "special_follow")[0].state, ActivityState.SKIPPED)
            proactive_after = {r.slot: r.state for r in runs.runs("2026-12-30", "proactive")}
            self.assertEqual(proactive_after["16:00"], ActivityState.SKIPPED)


if __name__ == "__main__":
    unittest.main()
