"""Hardware-aware outing gate for BiliBot scheduled browsing branches.

Prevents scheduled browsing slots from launching while local hardware is busy,
keeps deferred slots alive past Scheduler's 5-minute grace window, and re-checks
periodically until hardware stays idle across consecutive confirmation checks.
"""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import time
from typing import Awaitable, Callable

from bilibot_paths import logger
import hardware_idle

BROWSE_OUTING_KINDS = ("proactive", "special_follow", "bangumi", "dynamic_watch")
_STATE_VERSION = 1


def _default_policy_loader(config_path: Path | None) -> dict:
    try:
        return hardware_idle.load_policy(config_path)
    except Exception:
        return dict(hardware_idle.DEFAULT_POLICY)


def _default_idle_checker(config_path: Path | None) -> dict:
    return hardware_idle.check_idle(config_path, require_gpu=True)


class OutingGate:
    def __init__(
        self,
        state_path: Path | str,
        *,
        config_path: Path | str | None = None,
        kinds: tuple[str, ...] = BROWSE_OUTING_KINDS,
        idle_check: Callable[[], dict | Awaitable[dict]] | None = None,
        policy_loader: Callable[[], dict] | None = None,
        clock: Callable[[], float] = time.time,
        log=None,
    ):
        self.state_path = Path(state_path)
        self.config_path = Path(config_path) if config_path else hardware_idle.DEFAULT_CONFIG_PATH
        self.kinds = tuple(kinds)
        self._idle_check = idle_check or (lambda: asyncio.to_thread(_default_idle_checker, self.config_path))
        self._policy_loader = policy_loader or (lambda: _default_policy_loader(self.config_path))
        self._clock = clock
        self._log = log or logger
        self._pending: dict[str, dict] = self._load()

    def _load(self) -> dict[str, dict]:
        try:
            if not self.state_path.is_file():
                return {}
            data = json.loads(self.state_path.read_text(encoding="utf-8"))
            raw = data.get("pending") if isinstance(data, dict) else None
            if not isinstance(raw, dict):
                return {}
            loaded = {}
            for kind, entry in raw.items():
                if kind not in self.kinds or not isinstance(entry, dict):
                    continue
                if not isinstance(entry.get("day"), str) or not isinstance(entry.get("slot"), str):
                    continue
                loaded[kind] = {
                    "day": entry["day"],
                    "slot": entry["slot"],
                    "first_blocked_at": float(entry.get("first_blocked_at") or self._clock()),
                    "last_checked_at": float(entry.get("last_checked_at") or 0),
                    "next_check_at": float(entry.get("next_check_at") or 0),
                    "consecutive_idle": max(0, int(entry.get("consecutive_idle") or 0)),
                    "checks": max(1, int(entry.get("checks") or 1)),
                    "state": "confirming" if entry.get("state") == "confirming" else "waiting",
                    "reason": str(entry.get("reason") or "")[:300],
                }
            return loaded
        except Exception as exc:
            self._log.warning(f"[BiliBot] 读取延期出门状态失败，按空状态继续: {exc}")
            return {}

    def _save(self) -> None:
        try:
            self.state_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.state_path.with_name(f"{self.state_path.name}.{os.getpid()}.tmp")
            payload = {"version": _STATE_VERSION, "pending": self._pending}
            tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(tmp, self.state_path)
        except Exception as exc:
            self._log.warning(f"[BiliBot] 保存延期出门状态失败: {exc}")

    def snapshot(self) -> list[dict]:
        rows = []
        for kind, entry in sorted(self._pending.items()):
            rows.append({"kind": kind, **entry})
        return rows

    async def _probe(self, cache: dict) -> dict:
        if "result" in cache:
            return cache["result"]
        result = self._idle_check()
        if asyncio.iscoroutine(result) or hasattr(result, "__await__"):
            result = await result
        if not isinstance(result, dict) or not isinstance(result.get("idle"), bool):
            result = {"idle": False, "summary": "无法确认硬件空闲状态：检测结果无效"}
        cache["result"] = result
        return result

    @staticmethod
    def _is_planned(scheduler, day: str, kind: str, slot: str) -> bool:
        return any(
            run.slot == slot and run.state.value == "planned"
            for run in scheduler._runs.runs(day, kind)
        )

    @staticmethod
    def _launch_deferred(scheduler, branch, day: str, kind: str, slot: str) -> None:
        scheduler._runs.start(day, kind, slot)
        task = scheduler._spawn(
            scheduler._run(kind, day, slot, lambda b=branch, d=day, s=slot: b.run(d, s))
        )
        scheduler._tasks[kind] = task

    async def prepare_tick(self, scheduler, now, *, day: str, phase: str) -> set[str]:
        """Inspect due/deferred browse slots and return kinds to hold back from scheduler.tick."""
        policy = self._policy_loader()
        recheck_seconds = max(10, int(policy.get("bilibotRecheckSeconds") or 60))
        confirm_checks = max(1, int(policy.get("bilibotConfirmChecks") or 2))
        now_ts = float(self._clock())
        blocked_kinds: set[str] = set()
        probe_cache: dict = {}
        dirty = False

        # Drop or resolve stale deferred entries first.
        for kind, entry in list(self._pending.items()):
            branch = scheduler._branches.get(kind)
            if branch is None:
                self._pending.pop(kind, None)
                dirty = True
                continue
            if entry["day"] != day:
                if self._is_planned(scheduler, entry["day"], kind, entry["slot"]):
                    scheduler._runs.skip(entry["day"], kind, entry["slot"], "跨天放弃：前一日硬件持续高负载未出门")
                self._pending.pop(kind, None)
                dirty = True
                self._log.info(f"[BiliBot] 跨天放弃延期出门 {kind}（{entry['day']} {entry['slot']}）")
                continue
            if phase != "awake":
                if self._is_planned(scheduler, day, kind, entry["slot"]):
                    scheduler._runs.skip(day, kind, entry["slot"], "进入静默时段，硬件持续高负载未出门")
                self._pending.pop(kind, None)
                dirty = True
                self._log.info(f"[BiliBot] 进入静默时段，放弃延期出门 {kind}（{entry['slot']}）")
                continue
            if not branch.enabled() or not self._is_planned(scheduler, day, kind, entry["slot"]):
                self._pending.pop(kind, None)
                dirty = True

        if phase != "awake":
            if dirty:
                self._save()
            return blocked_kinds

        for kind in self.kinds:
            branch = scheduler._branches.get(kind)
            if branch is None or not branch.enabled():
                continue

            prepare = getattr(branch, "prepare", None)
            try:
                if prepare is not None:
                    prepare(day, now)
                elif not scheduler._runs.is_planned(day, kind):
                    scheduler._runs.plan(day, kind, branch.plan(day, now))
            except Exception as exc:
                self._log.error(f"[BiliBot] 定时活动 {kind} 排日程出错（等待硬件检查前跳过）: {exc}")
                blocked_kinds.add(kind)
                continue

            planned_due = []
            for run in scheduler._runs.runs(day, kind):
                if run.state.value != "planned":
                    continue
                slot_time = scheduler._slot_time(now, run.slot)
                if slot_time is not None and now >= slot_time:
                    planned_due.append((run, slot_time))

            if kind in self._pending:
                entry = self._pending[kind]
                blocked_kinds.add(kind)
                # Coalesce multiple overdue slots into the latest due slot to prevent a post-idle burst.
                if planned_due:
                    latest_run = planned_due[-1][0]
                    if latest_run.slot != entry["slot"]:
                        old_slot = entry["slot"]
                        if self._is_planned(scheduler, day, kind, old_slot):
                            scheduler._runs.skip(day, kind, old_slot, f"硬件高负载延期，已并入 {latest_run.slot}")
                        entry["slot"] = latest_run.slot
                        dirty = True
                        self._log.info(f"[BiliBot] {kind} 硬件仍紧张，延期时刻由 {old_slot} 合并至 {latest_run.slot}")

                if scheduler.busy(kind):
                    continue
                # Clamp stale future timestamps after clock jumps.
                if entry["next_check_at"] > now_ts + recheck_seconds:
                    entry["next_check_at"] = now_ts + recheck_seconds
                    dirty = True
                if now_ts < entry["next_check_at"]:
                    continue

                status = await self._probe(probe_cache)
                entry["last_checked_at"] = now_ts
                entry["checks"] += 1
                summary = str(status.get("summary") or "")[:300]
                if not status["idle"]:
                    prev_state = entry["state"]
                    entry["state"] = "waiting"
                    entry["consecutive_idle"] = 0
                    entry["reason"] = summary
                    entry["next_check_at"] = now_ts + recheck_seconds
                    dirty = True
                    if prev_state != "waiting" or entry["checks"] % 10 == 0:
                        waited_min = max(0, int((now_ts - entry["first_blocked_at"]) // 60))
                        self._log.info(
                            f"[BiliBot] 硬件仍高负载（已等待 {waited_min} 分钟，第 {entry['checks']} 次检测），"
                            f"{recheck_seconds}s 后继续复检 {kind}（{entry['slot']}）：{summary}"
                        )
                    continue

                entry["consecutive_idle"] += 1
                entry["reason"] = summary
                if entry["consecutive_idle"] >= confirm_checks:
                    slot = entry["slot"]
                    waited_min = max(0, int((now_ts - entry["first_blocked_at"]) // 60))
                    self._pending.pop(kind, None)
                    self._save()
                    dirty = False
                    if not scheduler.busy(kind) and self._is_planned(scheduler, day, kind, slot):
                        self._log.info(
                            f"[BiliBot] 硬件已确认空闲（连续 {confirm_checks} 次复检通过，等待 {waited_min} 分钟），"
                            f"补跑出门任务 {kind}（原定 {slot}）"
                        )
                        self._launch_deferred(scheduler, branch, day, kind, slot)
                else:
                    entry["state"] = "confirming"
                    entry["next_check_at"] = now_ts + recheck_seconds
                    dirty = True
                    self._log.info(
                        f"[BiliBot] 检测到硬件暂时空闲（{entry['consecutive_idle']}/{confirm_checks}），"
                        f"{recheck_seconds}s 后复核再出门：{kind}（{entry['slot']}）"
                    )
                continue

            # No deferred slot yet: only probe hardware when a slot is actually inside the grace window.
            in_grace = [(run, st) for run, st in planned_due if now - st < scheduler._grace]
            if not in_grace or scheduler.busy(kind):
                continue

            status = await self._probe(probe_cache)
            if status["idle"]:
                continue

            target_slot = in_grace[0][0].slot
            summary = str(status.get("summary") or "")[:300]
            self._pending[kind] = {
                "day": day,
                "slot": target_slot,
                "first_blocked_at": now_ts,
                "last_checked_at": now_ts,
                "next_check_at": now_ts + recheck_seconds,
                "consecutive_idle": 0,
                "checks": 1,
                "state": "waiting",
                "reason": summary,
            }
            dirty = True
            blocked_kinds.add(kind)
            self._log.info(
                f"[BiliBot] 硬件高负载，暂缓出门 {kind}（{target_slot}），每 {recheck_seconds}s 复检直至空闲：{summary}"
            )

        if dirty:
            self._save()
        return blocked_kinds

    async def tick_scheduler(self, scheduler, now) -> list[str]:
        """Run scheduler.tick while holding back hardware-deferred browse branches."""
        from core.lifecycle.day import today as bjt_today

        day = bjt_today(now)
        phase = scheduler.phase(now)
        blocked_kinds = await self.prepare_tick(scheduler, now, day=day, phase=phase)
        saved_enabled = {}
        try:
            for kind in blocked_kinds:
                branch = scheduler._branches.get(kind)
                if branch is not None:
                    saved_enabled[kind] = branch.enabled
                    branch.enabled = lambda: False
            return await scheduler.tick(now)
        finally:
            for kind, original in saved_enabled.items():
                scheduler._branches[kind].enabled = original
