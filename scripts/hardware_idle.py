"""Windows hardware resource idle checker and cross-process ASR mutex.

Uses only Python stdlib plus Win32 DLLs (kernel32, dxgi, pdh) so it never
imports torch/transformers and can run in both system Python and the BiliBot
venv without extra dependencies.
"""
from __future__ import annotations

import argparse
import contextlib
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import re
import sys
import time

DEFAULT_CONFIG_PATH = Path(__file__).resolve().parents[1] / "config" / "asr-idle.json"
DEFAULT_POLICY = {
    "enabled": True,
    "maxCpuPercent": 30.0,
    "maxRamPercent": 85.0,
    "minFreeRamGb": 4.0,
    "maxGpuPercent": 25.0,
    "maxVramPercent": 70.0,
    "minFreeVramGb": 4.5,
    "sampleSeconds": 1.0,
    "asrConfirmSamples": 2,
    "bilibotRecheckSeconds": 60,
    "bilibotConfirmChecks": 2,
}

_GIB = 1024 ** 3
_PDH_FMT_DOUBLE = 0x00000200
_PDH_MORE_DATA = 0x800007D2
_PDH_CSTATUS_VALID_DATA = 0x00000000
_PDH_CSTATUS_NEW_DATA = 0x00000001
_DXGI_ADAPTER_FLAG_SOFTWARE = 2
_WAIT_OBJECT_0 = 0x00000000
_WAIT_ABANDONED = 0x00000080
_WAIT_TIMEOUT = 0x00000102
_ASR_MUTEX_NAME = "Local\\HarmoniaLocalAsr"
_LUID_RE = re.compile(r"(luid_0x[0-9a-f]{8}_0x[0-9a-f]{8})", re.IGNORECASE)
_ENGTYPE_RE = re.compile(r"_engtype_(.+)$", re.IGNORECASE)


def _clamp_number(value, key, minimum, maximum):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"Invalid {key}: expected number")
    num = float(value)
    if num < minimum or num > maximum:
        raise ValueError(f"Invalid {key}: expected {minimum}..{maximum}")
    return num


def load_policy(config_path: Path | str | None = None) -> dict:
    """Load config/asr-idle.json with validation; return defaults if absent."""
    path = Path(config_path) if config_path else DEFAULT_CONFIG_PATH
    policy = dict(DEFAULT_POLICY)
    if not path.exists():
        return policy
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError("Invalid asr-idle.json: expected JSON object")
    if "enabled" in raw:
        if not isinstance(raw["enabled"], bool):
            raise ValueError("Invalid enabled: expected boolean")
        policy["enabled"] = raw["enabled"]
    bounds = {
        "maxCpuPercent": (1, 100),
        "maxRamPercent": (1, 100),
        "minFreeRamGb": (0, 1024),
        "maxGpuPercent": (1, 100),
        "maxVramPercent": (1, 100),
        "minFreeVramGb": (0, 1024),
        "sampleSeconds": (0.2, 10),
        "asrConfirmSamples": (1, 10),
        "bilibotRecheckSeconds": (10, 3600),
        "bilibotConfirmChecks": (1, 10),
    }
    for key, (low, high) in bounds.items():
        if key in raw:
            value = _clamp_number(raw[key], key, low, high)
            if key in ("asrConfirmSamples", "bilibotRecheckSeconds", "bilibotConfirmChecks"):
                value = int(round(value))
            policy[key] = value
    return policy


class _FILETIME(ctypes.Structure):
    _fields_ = [("dwLowDateTime", wintypes.DWORD), ("dwHighDateTime", wintypes.DWORD)]


class _MEMORYSTATUSEX(ctypes.Structure):
    _fields_ = [
        ("dwLength", wintypes.DWORD),
        ("dwMemoryLoad", wintypes.DWORD),
        ("ullTotalPhys", ctypes.c_uint64),
        ("ullAvailPhys", ctypes.c_uint64),
        ("ullTotalPageFile", ctypes.c_uint64),
        ("ullAvailPageFile", ctypes.c_uint64),
        ("ullTotalVirtual", ctypes.c_uint64),
        ("ullAvailVirtual", ctypes.c_uint64),
        ("ullAvailExtendedVirtual", ctypes.c_uint64),
    ]


class _LUID(ctypes.Structure):
    _fields_ = [("LowPart", wintypes.DWORD), ("HighPart", wintypes.LONG)]


class _DXGI_ADAPTER_DESC1(ctypes.Structure):
    _fields_ = [
        ("Description", wintypes.WCHAR * 128),
        ("VendorId", wintypes.UINT),
        ("DeviceId", wintypes.UINT),
        ("SubSysId", wintypes.UINT),
        ("Revision", wintypes.UINT),
        ("DedicatedVideoMemory", ctypes.c_size_t),
        ("DedicatedSystemMemory", ctypes.c_size_t),
        ("SharedSystemMemory", ctypes.c_size_t),
        ("AdapterLuid", _LUID),
        ("Flags", wintypes.UINT),
    ]


class _GUID(ctypes.Structure):
    _fields_ = [
        ("Data1", wintypes.DWORD),
        ("Data2", wintypes.WORD),
        ("Data3", wintypes.WORD),
        ("Data4", ctypes.c_ubyte * 8),
    ]


class _PDH_FMT_COUNTERVALUE(ctypes.Structure):
    _fields_ = [("CStatus", wintypes.DWORD), ("doubleValue", ctypes.c_double)]


class _PDH_FMT_COUNTERVALUE_ITEM_W(ctypes.Structure):
    _fields_ = [("szName", wintypes.LPWSTR), ("FmtValue", _PDH_FMT_COUNTERVALUE)]


def _filetime_to_int(ft: _FILETIME) -> int:
    return (int(ft.dwHighDateTime) << 32) | int(ft.dwLowDateTime)


def _read_system_times() -> tuple[int, int, int]:
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    idle, kernel, user = _FILETIME(), _FILETIME(), _FILETIME()
    if not kernel32.GetSystemTimes(ctypes.byref(idle), ctypes.byref(kernel), ctypes.byref(user)):
        raise OSError(ctypes.get_last_error(), "GetSystemTimes failed")
    return _filetime_to_int(idle), _filetime_to_int(kernel), _filetime_to_int(user)


def _cpu_percent_between(before: tuple[int, int, int], after: tuple[int, int, int]) -> float:
    idle_delta = after[0] - before[0]
    kernel_delta = after[1] - before[1]
    user_delta = after[2] - before[2]
    total = kernel_delta + user_delta
    if total <= 0:
        return 0.0
    busy = max(0, total - max(0, idle_delta))
    return max(0.0, min(100.0, (busy / total) * 100.0))


def _read_memory_status() -> dict:
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    status = _MEMORYSTATUSEX()
    status.dwLength = ctypes.sizeof(_MEMORYSTATUSEX)
    if not kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
        raise OSError(ctypes.get_last_error(), "GlobalMemoryStatusEx failed")
    total = int(status.ullTotalPhys)
    avail = int(status.ullAvailPhys)
    if total <= 0:
        raise RuntimeError("GlobalMemoryStatusEx returned zero total memory")
    used_percent = max(0.0, min(100.0, ((total - avail) / total) * 100.0))
    return {
        "ramPercent": round(used_percent, 1),
        "totalRamGb": round(total / _GIB, 2),
        "freeRamGb": round(avail / _GIB, 2),
    }


def _com_method(ptr: ctypes.c_void_p, index: int, restype, *argtypes):
    vtbl = ctypes.cast(ptr, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
    return ctypes.WINFUNCTYPE(restype, ctypes.c_void_p, *argtypes)(vtbl[index])


def _enumerate_dxgi_adapters() -> list[dict]:
    iid_factory1 = _GUID(
        0x770AAE78, 0xF26F, 0x4DBA,
        (ctypes.c_ubyte * 8)(0xA8, 0x29, 0x25, 0x3C, 0x83, 0xD1, 0xB3, 0x87),
    )
    dxgi = ctypes.WinDLL("dxgi")
    factory = ctypes.c_void_p()
    hr = dxgi.CreateDXGIFactory1(ctypes.byref(iid_factory1), ctypes.byref(factory))
    if hr != 0 or not factory.value:
        raise RuntimeError(f"CreateDXGIFactory1 failed: 0x{hr & 0xFFFFFFFF:08x}")
    adapters = []
    try:
        enum_adapters1 = _com_method(factory, 12, ctypes.c_long, wintypes.UINT, ctypes.POINTER(ctypes.c_void_p))
        index = 0
        while True:
            adapter = ctypes.c_void_p()
            hr = enum_adapters1(factory, index, ctypes.byref(adapter))
            if hr != 0 or not adapter.value:
                break
            try:
                get_desc1 = _com_method(adapter, 10, ctypes.c_long, ctypes.POINTER(_DXGI_ADAPTER_DESC1))
                desc = _DXGI_ADAPTER_DESC1()
                if get_desc1(adapter, ctypes.byref(desc)) == 0 and not (desc.Flags & _DXGI_ADAPTER_FLAG_SOFTWARE):
                    luid = f"luid_0x{desc.AdapterLuid.HighPart & 0xFFFFFFFF:08x}_0x{desc.AdapterLuid.LowPart & 0xFFFFFFFF:08x}"
                    adapters.append({
                        "name": str(desc.Description).strip(),
                        "luid": luid,
                        "totalVramBytes": int(desc.DedicatedVideoMemory),
                    })
            finally:
                _com_method(adapter, 2, wintypes.ULONG)(adapter)
            index += 1
    finally:
        _com_method(factory, 2, wintypes.ULONG)(factory)
    return adapters


def _read_pdh_array(pdh, counter) -> list[tuple[str, float]]:
    buf_size = wintypes.DWORD(0)
    item_count = wintypes.DWORD(0)
    for _ in range(4):
        rc = pdh.PdhGetFormattedCounterArrayW(
            counter, _PDH_FMT_DOUBLE, ctypes.byref(buf_size), ctypes.byref(item_count), None
        )
        rc &= 0xFFFFFFFF
        if rc not in (0, _PDH_MORE_DATA):
            raise RuntimeError(f"PdhGetFormattedCounterArrayW size query failed: 0x{rc:08x}")
        if buf_size.value == 0:
            return []
        buf = ctypes.create_string_buffer(buf_size.value)
        rc = pdh.PdhGetFormattedCounterArrayW(
            counter, _PDH_FMT_DOUBLE, ctypes.byref(buf_size), ctypes.byref(item_count), buf
        )
        rc &= 0xFFFFFFFF
        if rc == _PDH_MORE_DATA:
            continue
        if rc != 0:
            raise RuntimeError(f"PdhGetFormattedCounterArrayW failed: 0x{rc:08x}")
        items = ctypes.cast(buf, ctypes.POINTER(_PDH_FMT_COUNTERVALUE_ITEM_W))
        rows = []
        for idx in range(item_count.value):
            item = items[idx]
            if item.FmtValue.CStatus in (_PDH_CSTATUS_VALID_DATA, _PDH_CSTATUS_NEW_DATA) and item.szName:
                rows.append((item.szName, float(item.FmtValue.doubleValue)))
        return rows
    raise RuntimeError("PdhGetFormattedCounterArrayW kept resizing")


def select_gpu_metrics(adapters: list[dict], vram_rows: list[tuple[str, float]], engine_rows: list[tuple[str, float]]) -> dict:
    """Match PDH adapter LUIDs to DXGI adapters and compute peak engine utilization."""
    vram_by_luid: dict[str, float] = {}
    for name, value in vram_rows:
        match = _LUID_RE.search(name)
        if not match:
            continue
        luid = match.group(1).lower()
        vram_by_luid[luid] = max(vram_by_luid.get(luid, 0.0), max(0.0, value))

    matched = []
    seen = set()
    for adapter in adapters:
        luid = adapter["luid"].lower()
        if luid in seen or luid not in vram_by_luid or adapter["totalVramBytes"] <= 0:
            continue
        seen.add(luid)
        matched.append(adapter)
    if not matched:
        raise RuntimeError("No matching DXGI/PDH GPU adapter found")

    primary = max(matched, key=lambda item: item["totalVramBytes"])
    target_luids = {primary["luid"].lower()}
    # Match any duplicate virtual LUID sharing the same primary adapter name and VRAM capacity.
    for item in matched:
        if item["name"] == primary["name"] and item["totalVramBytes"] == primary["totalVramBytes"]:
            target_luids.add(item["luid"].lower())

    total_vram = primary["totalVramBytes"]
    used_vram = max(vram_by_luid[luid] for luid in target_luids if luid in vram_by_luid)
    free_vram = max(0.0, total_vram - used_vram)
    vram_percent = max(0.0, min(100.0, (used_vram / total_vram) * 100.0))

    by_engine: dict[tuple[str, str], float] = {}
    for name, value in engine_rows:
        if value <= 0:
            continue
        luid_match = _LUID_RE.search(name)
        if not luid_match:
            continue
        luid = luid_match.group(1).lower()
        if luid not in target_luids:
            continue
        eng_match = _ENGTYPE_RE.search(name)
        eng_type = eng_match.group(1).lower() if eng_match else "unknown"
        key = (luid, eng_type)
        by_engine[key] = by_engine.get(key, 0.0) + value
    gpu_percent = max(0.0, min(100.0, max(by_engine.values(), default=0.0)))

    return {
        "gpuName": primary["name"],
        "gpuPercent": round(gpu_percent, 1),
        "vramPercent": round(vram_percent, 1),
        "usedVramGb": round(used_vram / _GIB, 2),
        "totalVramGb": round(total_vram / _GIB, 2),
        "freeVramGb": round(free_vram / _GIB, 2),
    }


def collect_metrics(sample_seconds: float = 1.0, require_gpu: bool = True) -> dict:
    if os.name != "nt":
        raise RuntimeError("Hardware idle check requires Windows")
    interval = max(0.2, float(sample_seconds))
    mem = _read_memory_status()
    if not require_gpu:
        cpu_before = _read_system_times()
        time.sleep(interval)
        cpu_after = _read_system_times()
        return {"cpuPercent": round(_cpu_percent_between(cpu_before, cpu_after), 1), **mem}

    adapters = _enumerate_dxgi_adapters()
    pdh = ctypes.WinDLL("pdh")
    query = ctypes.c_void_p()
    rc = pdh.PdhOpenQueryW(None, 0, ctypes.byref(query)) & 0xFFFFFFFF
    if rc != 0:
        raise RuntimeError(f"PdhOpenQueryW failed: 0x{rc:08x}")
    try:
        eng_counter = ctypes.c_void_p()
        mem_counter = ctypes.c_void_p()
        rc = pdh.PdhAddEnglishCounterW(query, r"\GPU Engine(*)\Utilization Percentage", 0, ctypes.byref(eng_counter)) & 0xFFFFFFFF
        if rc != 0:
            raise RuntimeError(f"PdhAddEnglishCounterW(GPU Engine) failed: 0x{rc:08x}")
        rc = pdh.PdhAddEnglishCounterW(query, r"\GPU Adapter Memory(*)\Dedicated Usage", 0, ctypes.byref(mem_counter)) & 0xFFFFFFFF
        if rc != 0:
            raise RuntimeError(f"PdhAddEnglishCounterW(GPU Memory) failed: 0x{rc:08x}")

        rc = pdh.PdhCollectQueryData(query) & 0xFFFFFFFF
        if rc != 0:
            raise RuntimeError(f"Initial PdhCollectQueryData failed: 0x{rc:08x}")
        cpu_before = _read_system_times()
        time.sleep(interval)
        cpu_after = _read_system_times()
        rc = pdh.PdhCollectQueryData(query) & 0xFFFFFFFF
        if rc != 0:
            raise RuntimeError(f"Second PdhCollectQueryData failed: 0x{rc:08x}")

        vram_rows = _read_pdh_array(pdh, mem_counter)
        engine_rows = _read_pdh_array(pdh, eng_counter)
    finally:
        pdh.PdhCloseQuery(query)

    gpu = select_gpu_metrics(adapters, vram_rows, engine_rows)
    return {"cpuPercent": round(_cpu_percent_between(cpu_before, cpu_after), 1), **mem, **gpu}


def evaluate_metrics(metrics: dict, policy: dict, require_gpu: bool = True) -> list[str]:
    reasons = []
    if metrics["cpuPercent"] > policy["maxCpuPercent"]:
        reasons.append(f"CPU 占用 {metrics['cpuPercent']:.1f}% > {policy['maxCpuPercent']:.0f}%")
    if metrics["ramPercent"] > policy["maxRamPercent"]:
        reasons.append(f"内存占用 {metrics['ramPercent']:.1f}% > {policy['maxRamPercent']:.0f}%")
    if metrics["freeRamGb"] < policy["minFreeRamGb"]:
        reasons.append(f"可用内存 {metrics['freeRamGb']:.2f} GiB < {policy['minFreeRamGb']:.1f} GiB")
    if require_gpu:
        if metrics["gpuPercent"] > policy["maxGpuPercent"]:
            reasons.append(f"GPU 占用 {metrics['gpuPercent']:.1f}% > {policy['maxGpuPercent']:.0f}%")
        if metrics["vramPercent"] > policy["maxVramPercent"]:
            reasons.append(f"显存占用 {metrics['vramPercent']:.1f}% > {policy['maxVramPercent']:.0f}%")
        if metrics["freeVramGb"] < policy["minFreeVramGb"]:
            reasons.append(f"可用显存 {metrics['freeVramGb']:.2f} GiB < {policy['minFreeVramGb']:.1f} GiB")
    return reasons


def format_metrics_summary(metrics: dict | None) -> str:
    if not metrics:
        return "无硬件读数"
    parts = [
        f"CPU {metrics['cpuPercent']:.1f}%",
        f"内存 {metrics['ramPercent']:.1f}%（可用 {metrics['freeRamGb']:.2f} GiB）",
    ]
    if "gpuPercent" in metrics:
        parts.append(f"GPU {metrics['gpuPercent']:.1f}%")
        parts.append(f"显存 {metrics['vramPercent']:.1f}%（可用 {metrics['freeVramGb']:.2f}/{metrics['totalVramGb']:.2f} GiB）")
    return "，".join(parts)


def check_idle(
    config_path: Path | str | None = None,
    *,
    require_gpu: bool = True,
    samples: int | None = None,
    sample_seconds: float | None = None,
    collector=collect_metrics,
) -> dict:
    """Return idle verdict across consecutive samples; fail closed on any probe error."""
    try:
        policy = load_policy(config_path)
    except Exception as error:
        reason = f"无法读取硬件空闲配置：{error}"
        return {"idle": False, "enabled": True, "reasons": [reason], "summary": reason, "metrics": None, "error": str(error)}

    if not policy["enabled"]:
        return {"idle": True, "enabled": False, "reasons": [], "summary": "已关闭硬件空闲门控", "metrics": None, "policy": policy}

    count = int(samples) if samples is not None else int(policy["asrConfirmSamples"])
    count = max(1, min(10, count))
    interval = float(sample_seconds) if sample_seconds is not None else float(policy["sampleSeconds"])
    last_metrics = None
    for idx in range(count):
        try:
            metrics = collector(sample_seconds=interval, require_gpu=require_gpu)
        except Exception as error:
            reason = f"无法确认硬件空闲状态：{error}"
            return {"idle": False, "enabled": True, "reasons": [reason], "summary": reason, "metrics": last_metrics, "policy": policy, "error": str(error)}
        last_metrics = metrics
        reasons = evaluate_metrics(metrics, policy, require_gpu=require_gpu)
        if reasons:
            return {
                "idle": False,
                "enabled": True,
                "samplesChecked": idx + 1,
                "reasons": reasons,
                "summary": f"硬件繁忙（{'；'.join(reasons)}；当前 {format_metrics_summary(metrics)}）",
                "metrics": metrics,
                "policy": policy,
            }

    return {
        "idle": True,
        "enabled": True,
        "samplesChecked": count,
        "reasons": [],
        "summary": f"硬件空闲（连续 {count} 次采样；{format_metrics_summary(last_metrics)}）",
        "metrics": last_metrics,
        "policy": policy,
    }


@contextlib.contextmanager
def asr_mutex(name: str = _ASR_MUTEX_NAME):
    """Non-blocking cross-process mutex so two Whisper runs never overlap on GPU."""
    if os.name != "nt":
        yield True
        return
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateMutexW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR]
    kernel32.CreateMutexW.restype = wintypes.HANDLE
    kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel32.WaitForSingleObject.restype = wintypes.DWORD
    kernel32.ReleaseMutex.argtypes = [wintypes.HANDLE]
    kernel32.ReleaseMutex.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL

    handle = kernel32.CreateMutexW(None, False, name)
    if not handle:
        raise OSError(ctypes.get_last_error(), "CreateMutexW failed")
    acquired = False
    try:
        wait = kernel32.WaitForSingleObject(handle, 0)
        if wait in (_WAIT_OBJECT_0, _WAIT_ABANDONED):
            acquired = True
            yield True
        elif wait == _WAIT_TIMEOUT:
            yield False
        else:
            raise OSError(ctypes.get_last_error(), f"WaitForSingleObject failed: {wait}")
    finally:
        if acquired:
            kernel32.ReleaseMutex(handle)
        kernel32.CloseHandle(handle)


def main() -> int:
    parser = argparse.ArgumentParser(description="Check whether local hardware resources are idle for ASR / BiliBot.")
    parser.add_argument("--config", help="Path to asr-idle.json")
    parser.add_argument("--samples", type=int, help="Consecutive idle samples required")
    parser.add_argument("--sample-seconds", type=float, help="Seconds per sample")
    parser.add_argument("--cpu-only", action="store_true", help="Check CPU and RAM only")
    parser.add_argument("--json", action="store_true", help="Output JSON verdict")
    parser.add_argument("--exit-code", action="store_true", help="Exit 2 when hardware is busy")
    args = parser.parse_args()
    result = check_idle(
        args.config,
        require_gpu=not args.cpu_only,
        samples=args.samples,
        sample_seconds=args.sample_seconds,
    )
    if args.json:
        print(json.dumps(result, ensure_ascii=False))
        return 2 if args.exit_code and not result["idle"] else 0
    print(result["summary"])
    return 0 if result["idle"] else 2


if __name__ == "__main__":
    sys.exit(main())
