"""Harmonia host for the upstream LivingMemory engine (no AstrBot message adapters)."""
import asyncio
from contextlib import closing, suppress
from datetime import datetime
from importlib import import_module
import json
import logging
import math
from pathlib import Path
import re
import sqlite3
import sys
import time
from types import ModuleType


ROOT = Path(__file__).resolve().parents[1]
PERSONA = "harmonia"
COLLECTIONS = ("facts", "todos")
BILI_WATCH_IMPORTANCE = 0.15
BILI_WATCH_MAX_IMPORTANCE = 0.20
EPHEMERAL_IMPORTANCE = 0.15
EPHEMERAL_MAX_IMPORTANCE = 0.20
FACT_IMPORTANCE = 0.50
CORE_FACT_IMPORTANCE = 0.75
TODO_IMPORTANCE = 0.70
PROTECTED_IMPORTANCE_THRESHOLD = 0.60
VALID_TIERS = ("ephemeral", "normal", "core")


def read_initial_decay_rate():
    settings_path = ROOT / "runtime" / "memory-forget-settings.json"
    if settings_path.is_file():
        with suppress(Exception):
            data = json.loads(settings_path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                if data.get("enabled") is False:
                    return 0.0
                rate = data.get("decayRate")
                if isinstance(rate, (int, float)) and 0.0 <= rate <= 0.5:
                    return float(rate)
    return 0.03


def is_bili_watch_record(record):
    if not isinstance(record, dict):
        return False
    bili = record.get("bili")
    if isinstance(bili, dict):
        thread_id = str(bili.get("thread_id") or "")
        if (
            bili.get("memory_type") == "video"
            or bool(bili.get("bvid"))
            or thread_id in ("proactive_watch", "special_follow_watch")
            or thread_id.startswith("video:")
        ):
            return True
    source = record.get("source")
    if isinstance(source, dict) and source.get("channel") == "bilibili":
        message_id = str(source.get("messageId") or "")
        if message_id.startswith(("proactive_watch_", "special_follow_watch_", "video:")):
            return True
    return False


def is_bili_watch_meta(meta):
    if not isinstance(meta, dict):
        return False
    return is_bili_watch_record(meta.get("harmonia_record"))


def normalize_tier(record):
    if isinstance(record, dict):
        tier = record.get("tier")
        if tier in VALID_TIERS:
            return tier
    return "normal"


def initial_importance(collection, record):
    if is_bili_watch_record(record):
        return BILI_WATCH_IMPORTANCE
    if collection == "todos":
        return TODO_IMPORTANCE
    tier = normalize_tier(record)
    if tier == "ephemeral":
        return EPHEMERAL_IMPORTANCE
    if tier == "core":
        return CORE_FACT_IMPORTANCE
    return FACT_IMPORTANCE


def metadata_rows(directory):
    uri = (directory / "livingmemory.db").resolve().as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as db:
        return [(key, text, json.loads(meta)) for key, text, meta in db.execute(
            "SELECT id, text, metadata FROM documents "
            "WHERE json_extract(metadata, '$.persona_id') = ? "
            "AND coalesce(json_extract(metadata, '$.status'), 'active') = 'active' "
            "ORDER BY id", (PERSONA,)
        )]


def export(directory, ids=None):
    result = {"version": 2, "facts": [], "todos": []}
    for key, text, metadata in metadata_rows(directory):
        if ids is not None and key not in ids:
            continue
        collection = metadata.get("harmonia_collection", "facts")
        if collection not in COLLECTIONS:
            raise ValueError("Invalid memory collection")
        original = metadata.get("harmonia_record", {})
        row = dict(original) if isinstance(original, dict) else {"legacyValue": original}
        if "id" in row and "legacyId" not in row:
            row["legacyId"] = row["id"]
        result[collection].append({**row, "id": key, "text": text})
    return result


def load_upstream():
    """Supply the logging and type-only AstrBot bindings used by the engine subset."""
    vendor = ROOT / "vendor"
    astrbot = vendor / "livingmemory-astrbot" / "astrbot"
    upstream = vendor / "livingmemory-upstream"
    if not (astrbot / "core" / "db").is_dir() or not (upstream / "metadata.yaml").is_file():
        raise FileNotFoundError("LivingMemory dependencies are missing")
    logger = logging.getLogger("livingmemory")
    logger.disabled = True  # Upstream debug/error logging can include memory text.

    def namespace(name, directory=None, **members):
        module = ModuleType(name)
        if directory is not None:
            module.__path__ = [str(directory)]
        vars(module).update(members)
        sys.modules[name] = module

    for name in ("astrbot", "astrbot.core", "astrbot.core.db", "astrbot.core.db.vec_db",
                 "astrbot.core.db.vec_db.faiss_impl", "astrbot.core.knowledge_base",
                 "astrbot.core.knowledge_base.retrieval", "astrbot.core.provider"):
        namespace(name, astrbot.joinpath(*name.split(".")[1:]), logger=logger)
    namespace("astrbot.api", logger=logger, sp=None)
    namespace("astrbot.api.event", AstrMessageEvent=object)
    namespace("astrbot.api.star", Context=object)
    namespace("astrbot.core.provider.provider", EmbeddingProvider=object, RerankProvider=object)
    namespace("astrbot_plugin_livingmemory", upstream)
    engine = import_module("astrbot_plugin_livingmemory.core.managers.memory_engine").MemoryEngine
    vector_db = import_module("astrbot.core.db.vec_db.faiss_impl.vec_db").FaissVecDB
    return engine, vector_db


class LocalEmbedding:
    def __init__(self):
        from fastembed import TextEmbedding

        self.model = TextEmbedding("BAAI/bge-small-zh-v1.5", threads=2, local_files_only=True,
                                   specific_model_path=str(ROOT / "vendor" / "livingmemory-model"))

    def get_dim(self):
        return self.model.embedding_size

    async def get_embedding(self, text):
        return (await self.get_embeddings_batch([text]))[0]

    async def get_embeddings_batch(self, texts, batch_size=16, **_host_options):
        return [vector.tolist() for vector in self.model.embed(texts, batch_size=min(batch_size, 16))]


async def open_engine(directory):
    memory_engine, vector_db = load_upstream()
    import faiss
    import jieba

    jieba.setLogLevel(logging.ERROR)
    jieba.dt.tmp_dir = str(ROOT.parent / ".cache" / "livingmemory")
    Path(jieba.dt.tmp_dir).mkdir(parents=True, exist_ok=True)
    faiss.omp_set_num_threads(2)
    directory.mkdir(parents=True, exist_ok=True)
    db_path = str(directory / "livingmemory.db")
    provider = LocalEmbedding()
    documents = vector_db(db_path, str(directory / "memory.faiss"), provider)
    graph = vector_db(str(directory / "graph.db"), str(directory / "graph.faiss"), provider)
    await documents.initialize()
    await graph.initialize()
    engine = memory_engine(db_path, documents, graph_vector_db=graph, config={
        "graph_memory_enabled": True,
        "graph_document_path": str(directory / "graph.db"),
        "recent_memory_count": 0,
        "decay_rate": read_initial_decay_rate(),
    })
    engine._harmonia_provider = provider
    try:
        await engine.initialize()
    except Exception:
        await engine.close()
        await documents.close()
        raise
    return engine


def timestamp(record):
    value = record.get("at") if isinstance(record, dict) else None
    if isinstance(value, (int, float)):
        return value / 1000
    if isinstance(value, str):
        with suppress(ValueError, OverflowError):
            return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    return time.time()


async def add(engine, collection, record, key):
    if collection not in COLLECTIONS:
        raise ValueError("Invalid memory collection")
    text = record if isinstance(record, str) else record["text"]
    return await engine.add_memory(text, persona_id=PERSONA, preserve_create_time=True,
                                   importance=initial_importance(collection, record), metadata={
        "adapter_id": "harmonia",
        "create_time": timestamp(record),
        "harmonia_collection": collection,
        "harmonia_record": record,
        "harmonia_import_key": key,
    })


async def migrate(engine, directory, source_path):
    from hashlib import sha256

    original = json.loads(source_path.read_text(encoding="utf-8-sig"))
    expected = {}
    for collection in COLLECTIONS:
        for index, record in enumerate(original[collection]):
            packed = json.dumps(record, ensure_ascii=False, sort_keys=True)
            key = f"{collection}:{index}:" + sha256(packed.encode()).hexdigest()
            expected[key] = (collection, record)
    stored = {meta["harmonia_import_key"]: (meta["harmonia_collection"], meta["harmonia_record"], text)
              for _, text, meta in metadata_rows(directory) if meta.get("harmonia_import_key")}
    if stored.keys() - expected.keys():
        raise ValueError("Import source differs from database")
    for key, (collection, record) in expected.items():
        if key not in stored:
            await add(engine, collection, record, key)
    actual = metadata_rows(directory)
    if len(actual) != len(expected) or any(
        expected.get(meta.get("harmonia_import_key")) != (meta.get("harmonia_collection"), meta.get("harmonia_record"))
        or text != (meta["harmonia_record"] if isinstance(meta["harmonia_record"], str) else meta["harmonia_record"]["text"])
        for _, text, meta in actual
    ):
        raise ValueError("Migration round-trip differs from source")
    if engine.faiss_db.embedding_storage.index.ntotal != len(expected):
        raise ValueError("Vector index count differs from source")
    if engine.graph_vector_db.embedding_storage.index.ntotal != len(expected):
        raise ValueError("Graph index count differs from source")
    return {name: len(original[name]) for name in COLLECTIONS}


async def apply_changes(engine, directory, request):
    rows = {key: (text, meta) for key, text, meta in metadata_rows(directory)}
    # A native text replacement assigns a new document ID; one action per input ID.
    edits = {change["id"]: change for change in request.get("edits", [])}
    for key, change in edits.items():
        if "expected" in change and (key not in rows or rows[key][0] != change["expected"]):
            return False
    for key, change in edits.items():
        if key not in rows:
            continue
        text, meta = rows[key]
        record = meta.get("harmonia_record", {})
        record = dict(record) if isinstance(record, dict) else {"legacyValue": record}
        record.update(source_fields(request))
        origin = request["source"]
        if isinstance(origin, dict) and origin.get("channel") == "bilibili" and isinstance(change.get("bili"), dict):
            record["bili"] = change["bili"]
        if change.get("text") == "":
            if not await engine.delete_memory(key):
                raise RuntimeError("LivingMemory deletion failed")
            continue
        if "done" in change:
            if meta.get("harmonia_collection") != "todos":
                raise ValueError("Expected a todo")
            record["done"] = change["done"]
        if "tier" in change:
            if meta.get("harmonia_collection") != "facts":
                raise ValueError("Expected a fact")
            tier = change["tier"]
            if tier not in VALID_TIERS:
                raise ValueError("Invalid fact tier")
            if tier == "normal":
                record.pop("tier", None)
            else:
                record["tier"] = tier
        record["text"] = change.get("text", text)
        update = {"metadata": {"harmonia_record": record}}
        if "tier" in change and not is_bili_watch_record(record):
            update["importance"] = initial_importance(meta.get("harmonia_collection", "facts"), record)
        if record["text"] != text:
            update["content"] = record["text"]
        if not await engine.update_memory(key, update):
            raise RuntimeError("LivingMemory edit failed")
    existing = export(directory)
    for collection in COLLECTIONS:
        for record in request.get(collection, []):
            if any(row["text"] == record["text"] and (
                not row.get("done") if collection == "todos" else row.get("source") == record.get("source")
            ) for row in existing[collection]):
                continue
            await add(engine, collection, record, None)
            existing[collection].append(record)
    return True


def source_fields(request):
    return {"updatedFrom": request["source"], "updatedAt": request["at"]}


TOPIC_STOPWORDS = frozenset({
    "的", "了", "呢", "吗", "啊", "吧", "呀", "哇", "哦", "嗯", "哈", "嘛",
    "我", "你", "他", "她", "它", "我们", "你们", "他们", "这", "那", "在", "是",
    "有", "和", "与", "就", "也", "都", "还", "很", "太", "真", "好", "去", "来",
    "说", "看", "想", "给", "把", "被", "让", "对", "于", "里", "上", "下", "中",
    "不", "没", "没有", "什么", "怎么", "为什么", "可以", "这个", "那个", "一个",
    "一些", "有点", "一下", "刚才", "刚刚", "现在", "今天", "昨天", "明天", "大家",
    "看看", "是不是", "感觉", "觉得", "好像", "其实", "就是", "然后", "或者", "因为",
})
TOKEN_PATTERN = re.compile(r"[\u4e00-\u9fffA-Za-z0-9]{2,}")
CJK_CHAR = re.compile(r"[\u4e00-\u9fff]")


def extract_topic_tokens(text):
    import jieba

    tokens = []
    seen = set()

    def push(value):
        if not value or value in TOPIC_STOPWORDS or not TOKEN_PATTERN.fullmatch(value):
            return
        if value not in seen:
            seen.add(value)
            tokens.append(value)

    singles = []
    for word in jieba.lcut(text):
        cleaned = word.strip().lower()
        if len(cleaned) == 1 and CJK_CHAR.fullmatch(cleaned) and cleaned not in TOPIC_STOPWORDS:
            singles.append(cleaned)
            if len(singles) >= 2:
                push(singles[-2] + singles[-1])
            continue
        singles.clear()
        push(cleaned)
        if len(tokens) >= 48:
            break
    return tokens[:48]


def unit_vector(vec):
    norm = math.sqrt(sum(x * x for x in vec))
    if norm <= 0:
        return []
    return [round(x / norm, 6) for x in vec]


async def topic_features(provider, raw_texts):
    if not isinstance(raw_texts, list) or len(raw_texts) > 64:
        raise ValueError("Invalid topic_features input")
    cleaned = [str(item or "").strip()[:800] for item in raw_texts]
    non_empty = [(index, text) for index, text in enumerate(cleaned) if text]
    vectors = {}
    if non_empty:
        batch = [text for _, text in non_empty]
        embedded = await asyncio.to_thread(
            lambda: [vector.tolist() for vector in provider.model.embed(batch, batch_size=min(len(batch), 16))]
        )
        for (index, _), vec in zip(non_empty, embedded):
            vectors[index] = unit_vector(vec)
    items = []
    for index, text in enumerate(cleaned):
        if not text:
            items.append({"embedding": [], "tokens": []})
        else:
            items.append({"embedding": vectors.get(index, []), "tokens": extract_topic_tokens(text)})
    return {"items": items}


def row_create_time(meta):
    raw = meta.get("create_time")
    if isinstance(raw, (int, float)) and math.isfinite(raw):
        return float(raw)
    return timestamp(meta.get("harmonia_record"))


def row_category(meta):
    if is_bili_watch_meta(meta):
        return "bili_watch"
    if meta.get("harmonia_collection") == "todos":
        return "todo"
    tier = normalize_tier(meta.get("harmonia_record"))
    if tier == "ephemeral":
        return "ephemeral"
    if tier == "core":
        return "core"
    return "fact"


def row_importance(meta):
    raw = meta.get("importance")
    if isinstance(raw, (int, float)) and math.isfinite(raw):
        return max(0.0, min(1.0, float(raw)))
    cat = row_category(meta)
    if cat in ("bili_watch", "ephemeral"):
        return EPHEMERAL_IMPORTANCE
    if cat == "core":
        return CORE_FACT_IMPORTANCE
    if cat == "todo":
        return TODO_IMPORTANCE
    return FACT_IMPORTANCE


def configure_engine(engine, settings):
    if not isinstance(settings, dict):
        raise ValueError("Invalid LivingMemory settings")
    enabled = settings.get("enabled", True) is not False
    raw_rate = settings.get("decayRate", 0.03)
    if not isinstance(raw_rate, (int, float)) or not math.isfinite(raw_rate) or raw_rate < 0.0 or raw_rate > 0.5:
        raise ValueError("Invalid LivingMemory decayRate")
    decay_rate = float(raw_rate) if enabled else 0.0
    engine.config["decay_rate"] = decay_rate
    if engine.hybrid_retriever is not None:
        engine.hybrid_retriever.decay_rate = decay_rate
    if engine.graph_retriever is not None:
        engine.graph_retriever.decay_rate = decay_rate
    engine._invalidate_search_cache()
    return {"decayRate": decay_rate}


def forget_inspect(directory, now_ts=None):
    now = float(now_ts) if isinstance(now_ts, (int, float)) and math.isfinite(now_ts) else time.time()
    items = {}
    counts = {"total": 0, "biliWatch": 0, "ephemeral": 0, "core": 0, "facts": 0, "todos": 0}
    importance_sum = 0.0
    bili_importance_sum = 0.0
    ephemeral_importance_sum = 0.0
    for key, _text, meta in metadata_rows(directory):
        category = row_category(meta)
        importance = row_importance(meta)
        created = row_create_time(meta)
        last_access = meta.get("last_access_time")
        access_count = meta.get("access_count") or 0
        rec = meta.get("harmonia_record")
        done = bool(rec.get("done")) if isinstance(rec, dict) and category == "todo" else None
        items[str(key)] = {
            "category": category,
            "importance": round(importance, 4),
            "createTime": created,
            "ageDays": round(max(0.0, (now - created) / 86400.0), 2),
            "lastAccessTime": float(last_access) if isinstance(last_access, (int, float)) else created,
            "accessCount": int(access_count) if isinstance(access_count, (int, float)) else 0,
            **({"done": done} if done is not None else {}),
        }
        counts["total"] += 1
        importance_sum += importance
        if category == "bili_watch":
            counts["biliWatch"] += 1
            bili_importance_sum += importance
        elif category == "ephemeral":
            counts["ephemeral"] += 1
            ephemeral_importance_sum += importance
        elif category == "core":
            counts["core"] += 1
        elif category == "todo":
            counts["todos"] += 1
        else:
            counts["facts"] += 1
    return {
        "items": items,
        "summary": {
            **counts,
            "avgImportance": round(importance_sum / counts["total"], 4) if counts["total"] else 0.0,
            "biliAvgImportance": round(bili_importance_sum / counts["biliWatch"], 4) if counts["biliWatch"] else 0.0,
            "ephemeralAvgImportance": round(ephemeral_importance_sum / counts["ephemeral"], 4) if counts["ephemeral"] else 0.0,
        },
    }


def recent_ephemeral_ids(directory, hours=24, scope=None, now_ts=None):
    if not isinstance(hours, (int, float)) or not math.isfinite(hours) or hours <= 0:
        return set()
    now = float(now_ts) if isinstance(now_ts, (int, float)) and math.isfinite(now_ts) else time.time()
    cutoff = now - float(hours) * 3600.0
    matched = set()
    for key, _text, meta in metadata_rows(directory):
        if row_category(meta) != "ephemeral":
            continue
        if row_create_time(meta) < cutoff:
            continue
        if isinstance(scope, dict):
            rec = meta.get("harmonia_record")
            src = rec.get("source") if isinstance(rec, dict) else None
            if not isinstance(src, dict):
                continue
            if scope.get("owner") and scope.get("kind") == "private":
                owner_ids = {str(x) for x in (scope.get("ownerQQ"), scope.get("ownerWechat")) if x}
                if src.get("kind") != "private" or str(src.get("userId") or "") not in owner_ids:
                    continue
            elif scope.get("kind") == "group":
                if src.get("kind") != "group" or str(src.get("groupId") or "") != str(scope.get("groupId") or ""):
                    continue
            elif scope.get("kind") == "private":
                if (src.get("channel") != scope.get("channel") or src.get("kind") != "private"
                        or str(src.get("userId") or "") != str(scope.get("userId") or "")):
                    continue
            else:
                continue
        matched.add(key)
    return matched


async def run_auto_forget(engine, directory, request):
    now_raw = request.get("now")
    now = float(now_raw) if isinstance(now_raw, (int, float)) and math.isfinite(now_raw) else time.time()
    enabled = request.get("enabled", True) is not False
    force = bool(request.get("force", False))
    decay_rate = max(0.0, min(0.5, float(request.get("decayRate", 0.03))))
    decay_days = max(0.0, min(30.0, float(request.get("decayDays", 1.0))))
    general_max_age_days = max(0.0, float(request.get("generalMaxAgeDays", 90.0)))
    importance_threshold = max(0.0, min(1.0, float(request.get("importanceThreshold", 0.25))))
    protect_todos = request.get("protectTodos", True) is not False
    bili_enabled = request.get("biliWatchEnabled", True) is not False
    bili_max_age_days = max(0.0, float(request.get("biliWatchMaxAgeDays", 2.0)))
    bili_multiplier = max(1.0, min(20.0, float(request.get("biliWatchDecayMultiplier", 5.0))))
    ephemeral_enabled = request.get("ephemeralEnabled", True) is not False
    ephemeral_max_age_days = max(0.0, float(request.get("ephemeralMaxAgeDays", 1.0)))
    ephemeral_multiplier = max(1.0, min(20.0, float(request.get("ephemeralDecayMultiplier", 5.0))))

    rows = metadata_rows(directory)
    if not enabled and not force:
        bili_remaining = sum(1 for _k, _t, meta in rows if row_category(meta) == "bili_watch")
        ephemeral_remaining = sum(1 for _k, _t, meta in rows if row_category(meta) == "ephemeral")
        return {
            "skipped": True,
            "deleted": 0,
            "biliDeleted": 0,
            "ephemeralDeleted": 0,
            "generalDeleted": 0,
            "decayed": 0,
            "remaining": len(rows),
            "biliRemaining": bili_remaining,
            "ephemeralRemaining": ephemeral_remaining,
            "deletedIds": [],
        }

    configure_engine(engine, {"enabled": enabled or force, "decayRate": decay_rate})
    if engine.db_connection is not None:
        await engine._flush_access_updates()

    bili_ids = []
    ephemeral_ids = []
    general_ids = []
    importance_updates = []

    for key, _text, meta in rows:
        category = row_category(meta)
        importance = row_importance(meta)
        created = row_create_time(meta)
        age_days = max(0.0, (now - created) / 86400.0)
        rec = meta.get("harmonia_record")
        todo_done = bool(rec.get("done")) if isinstance(rec, dict) and category == "todo" else False
        protected_todo = category == "todo" and protect_todos and not todo_done

        new_importance = importance
        if category == "bili_watch" and bili_enabled:
            new_importance = min(new_importance, BILI_WATCH_MAX_IMPORTANCE)
            if decay_rate > 0.0 and decay_days > 0.0:
                bili_rate = min(0.95, decay_rate * bili_multiplier)
                new_importance = max(0.01, round(new_importance * ((1.0 - bili_rate) ** decay_days), 4))
        elif category == "ephemeral" and ephemeral_enabled:
            new_importance = min(new_importance, EPHEMERAL_MAX_IMPORTANCE)
            if decay_rate > 0.0 and decay_days > 0.0:
                eph_rate = min(0.95, decay_rate * ephemeral_multiplier)
                new_importance = max(0.01, round(new_importance * ((1.0 - eph_rate) ** decay_days), 4))
        elif not protected_todo and decay_rate > 0.0 and decay_days > 0.0 and importance < PROTECTED_IMPORTANCE_THRESHOLD:
            access_count = float(meta.get("access_count") or 0.0)
            last_access = float(meta.get("last_access_time") or 0.0)
            recent_factor = 1.0 if last_access >= now - 30.0 * 86400.0 else 0.5
            access_factor = min(1.0, access_count / 10.0)
            effective_rate = decay_rate * (1.0 - 0.5 * access_factor * recent_factor)
            new_importance = max(0.01, round(importance * ((1.0 - effective_rate) ** decay_days), 4))

        if category == "bili_watch" and bili_enabled and age_days > bili_max_age_days:
            bili_ids.append(key)
        elif category == "ephemeral" and ephemeral_enabled and age_days > ephemeral_max_age_days:
            ephemeral_ids.append(key)
        elif category not in ("bili_watch", "ephemeral") and not protected_todo and age_days > general_max_age_days and new_importance < importance_threshold:
            general_ids.append(key)
        elif abs(new_importance - importance) >= 1e-4:
            importance_updates.append((new_importance, key))

    if importance_updates and engine.db_connection is not None:
        async with engine._write_transaction() as connection:
            await connection.executemany(
                "UPDATE documents SET metadata = json_set(metadata, '$.importance', ?) WHERE id = ?",
                importance_updates,
            )

    delete_ids = bili_ids + ephemeral_ids + general_ids
    if delete_ids:
        deleted_count = await engine.batch_delete_memories(delete_ids)
        if deleted_count != len(delete_ids):
            raise RuntimeError("LivingMemory auto-forget deletion incomplete")

    engine._invalidate_search_cache()
    after_rows = metadata_rows(directory)
    bili_remaining = sum(1 for _k, _t, meta in after_rows if row_category(meta) == "bili_watch")
    ephemeral_remaining = sum(1 for _k, _t, meta in after_rows if row_category(meta) == "ephemeral")
    return {
        "skipped": False,
        "deleted": len(delete_ids),
        "biliDeleted": len(bili_ids),
        "ephemeralDeleted": len(ephemeral_ids),
        "generalDeleted": len(general_ids),
        "decayed": len(importance_updates),
        "remaining": len(after_rows),
        "biliRemaining": bili_remaining,
        "ephemeralRemaining": ephemeral_remaining,
        "deletedIds": delete_ids,
    }


async def dispatch(engine, directory, request):
    match request["op"]:
        case "status":
            rows = metadata_rows(directory)
            return {"backend": "LivingMemory 2.10.0", "records": len(rows),
                    "vectors": engine.faiss_db.embedding_storage.index.ntotal,
                    "graphVectors": engine.graph_vector_db.embedding_storage.index.ntotal}
        case "list":
            return export(directory)
        case "recall":
            query = request["query"].strip()
            results = await engine.search_memories(query, k=12, persona_id=PERSONA) if query else []
            ids = {row.doc_id for row in results}
            ephemeral_hours = request.get("recentEphemeralHours")
            if isinstance(ephemeral_hours, (int, float)) and ephemeral_hours > 0:
                ids |= recent_ephemeral_ids(directory, hours=ephemeral_hours, scope=request.get("ephemeralScope"), now_ts=request.get("now"))
            return export(directory, ids)
        case "topic_features":
            return await topic_features(engine._harmonia_provider, request.get("texts"))
        case "apply":
            return await apply_changes(engine, directory, request)
        case "configure":
            return configure_engine(engine, request.get("settings"))
        case "forget_inspect":
            return forget_inspect(directory, request.get("now"))
        case "auto_forget":
            return await run_auto_forget(engine, directory, request)
        case _:
            raise ValueError("Unsupported LivingMemory operation")


async def run(args):
    action, directory, *rest = args
    directory = Path(directory)
    if action == "export":
        return export(directory)
    engine = await open_engine(directory)
    try:
        if action == "migrate":
            return await migrate(engine, directory, Path(rest[0]))
        if action != "serve":
            raise ValueError("Unknown LivingMemory command")
        while line := await asyncio.to_thread(sys.stdin.buffer.readline):
            request = json.loads(line)
            try:
                result = await dispatch(engine, directory, request)
                send({"id": request["id"], "result": result})
            except Exception as error:
                send({"id": request["id"], "error": type(error).__name__})
    finally:
        await engine.close()
        await engine.faiss_db.close()


def send(result):
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8") + b"\n")
    sys.stdout.buffer.flush()


if __name__ == "__main__":
    result = asyncio.run(run(sys.argv[1:]))
    if result is not None:
        send(result)


