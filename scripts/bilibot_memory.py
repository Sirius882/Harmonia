"""BiliBot memory policies on top of the one LivingMemory store."""
import asyncio
from contextlib import asynccontextmanager
from hashlib import sha256
import json

from bilibot_paths import STATE


def install_memory(bot, context):
    from core.domain.memory import Memories

    old = bot.memories
    marker = STATE / "livingmemory-imported.json"

    def key(row):
        if raw := row.get("rpid"):
            return str(raw)
        return "legacy:" + sha256(json.dumps(row, sort_keys=True, default=str).encode()).hexdigest()

    def project(row):
        details = row.get("bili")
        if not isinstance(details, dict):
            return {"rpid": f"livingmemory:{row['id']}", "text": row["text"], "source": "livingmemory",
                    "memory_type": "todo" if "done" in row else "memory", "time": row.get("at", ""),
                    "done": row.get("done"), "_id": row["id"]}
        return {**details, "_id": row["id"], "text": row["text"]}

    def clean(record):
        return {k: v for k, v in record.items() if k not in {"embedding", "_id", "_sqlite_id"}}

    def is_watch_record(record):
        if not isinstance(record, dict):
            return False
        mtype = str(record.get("memory_type") or "")
        tid = str(record.get("thread_id") or "")
        return mtype in {"video", "bangumi"} or tid.startswith("dynamic_watch:")

    class SharedMemories(Memories):
        def __init__(self):
            super().__init__(prepare=old._prepare, normalize=old._normalize, layered=old._layered,
                             load_state=lambda: {}, save_state=lambda _state: None, save_backup=lambda _rows: None)
            self.current = {}
            self.last_refresh = 0

        async def rpc(self, op, **fields):
            return await context.call_host("bridge", {"op": op, **fields})

        async def initialize(self):
            await self.refresh(force=True)
            if marker.exists():
                return True
            legacy = {key(row): row for row in old.records}
            if layer := old._store():
                sqlite_rows = await layer.memories.load_legacy()
                if not old._pending():
                    legacy.update({key(row): row for row in sqlite_rows})
                else:
                    for row in sqlite_rows:
                        legacy.setdefault(key(row), row)
            for entry in bot.states.permanent_memory.read([]):
                if isinstance(entry, dict):
                    text = entry.get("text") or entry.get("content")
                else:
                    text = entry
                if isinstance(text, str) and text.strip():
                    row = {"text": text, "source": "bilibili", "memory_type": "self"}
                    legacy.setdefault(key(row), row)
            for row_id, row in legacy.items():
                if isinstance(row.get("text"), str) and row["text"].strip() and not is_watch_record(row) and row_id not in self.current:
                    await self.save({**clean(row), "rpid": row_id})
            temp = marker.with_suffix(".tmp")
            temp.write_text(json.dumps({"version": 1, "records": len(legacy)}), encoding="utf-8")
            temp.replace(marker)
            old.records.clear()
            return True

        async def refresh(self, force=False):
            async with self.lock:
                await self._refresh_unlocked(force)

        async def _refresh_unlocked(self, force=False):
            now = asyncio.get_running_loop().time()
            if not force and self.last_refresh and now - self.last_refresh < 15:
                return
            rows = (await self.rpc("list"))["facts"]
            self.records = [self._normalize(project(row)) for row in rows if isinstance(row.get("bili"), dict)]
            self.current = {key(row): {**row} for row in self.records if row.get("source") != "livingmemory"}
            self.last_refresh = now

        async def _write(self, record):
            if is_watch_record(record):
                return
            previous = self.current.get(key(record))
            fields = clean(record)
            if previous and clean(previous) == fields:
                return
            await self.rpc("save", record=fields, previous={"id": previous["_id"], "text": previous["text"]} if previous else None)

        async def save_unlocked(self, record):
            prepared = self._prepare(clean(record))
            prepared["rpid"] = key(prepared)
            await self._write(prepared)
            await self._refresh_unlocked(force=True)

        async def find(self, **filters):
            if not self.lock.locked():
                await self.refresh()
            if not filters.get("has_vector"):
                return self.find_sync(**filters)
            return []

        async def recalled(self, query):
            rows = await self.rpc("recall", query=str(query)[:6000])
            return [project(row) for row in rows["facts"] + rows.get("todos", [])]

        async def _sync_unlocked(self):
            next_rows = {key(row): row for row in self.records if row.get("source") != "livingmemory"}
            for row in next_rows.values():
                await self._write(self._prepare(clean(row)))
            for record_id in self.current.keys() - next_rows.keys():
                row = self.current[record_id]
                await self.rpc("delete", id=row["_id"], text=row["text"])
            await self._refresh_unlocked(force=True)

        @asynccontextmanager
        async def editing(self):
            async with self.lock:
                await self._refresh_unlocked(force=True)
                yield self
                await self._sync_unlocked()

    bot.memories = SharedMemories()
    recall = bot.memory_recall

    async def search(query_text, limit=5, source=None, memory_types=None, user_id=None, score_threshold=0.5, *, reader_scope, tag=None):
        rows = await bot.memories.recalled(query_text)
        choices = [row for row in rows if (not source or row.get("source") == source)
                   and (not memory_types or row.get("memory_type") in memory_types)
                   and (not user_id or row.get("user_id") == str(user_id))
                   and (not tag or tag in row.get("tags", []))]
        return [(1.0, row) for row in choices[:limit]]

    async def global_search(query_text, current_oid=0, limit=5, reader_scope="bili_comment", user_id="", exclude_rpids=()):
        rows = await bot.memories.recalled(query_text)
        choices = [row for row in rows if (not current_oid or str(row.get("oid")) != str(current_oid))
                   and row.get("rpid") not in exclude_rpids]
        return [f"[{row['_id']}] {str(row.get('time') or '')[:10]} "
                + (("（待办已完成）" if row.get("done") else "（待办未完成）") if row.get("memory_type") == "todo" else "")
                + row["text"] for row in choices[:limit]]

    async def rank(query_text, candidates, *, limit, threshold):
        identifiers = {str(row.get("rpid")) for row in candidates}
        return [row for row in await bot.memories.recalled(query_text) if str(row.get("rpid")) in identifiers][:limit]

    async def user_search(user_id, query_text, memory_types=None, reader_scope="bili_comment"):
        hits = await search(query_text, user_id=user_id, memory_types=memory_types, reader_scope=reader_scope)
        return [row for _, row in hits]

    recall._rank_by_meaning = rank
    recall._get_user_semantic_memories = user_search
    recall._search_memories_raw = search
    recall._search_global_relevant = global_search
