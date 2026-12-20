"""Source-neutral I/O and entry protocol; source policies belong to each script."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import subprocess
import sys
from urllib.parse import urlparse
from urllib.request import Request, urlopen
from uuid import uuid4
from lxml import html

SKILL = Path(__file__).resolve().parents[1]
ROOT = SKILL.parents[2]
CACHE = SKILL / ".cache"
DOCS = SKILL / "docs"
HOUR = 3600

def fetch(url, headers=None):
    merged = {"User-Agent": "Harmonia-TimelySearch/1.0", "Accept": "*/*", **(headers or {})}
    request = Request(url, headers=merged)
    with urlopen(request, timeout=30) as response:
        data = response.read(20 * 1024 * 1024 + 1)
        if len(data) > 20 * 1024 * 1024:
            raise ValueError("Response exceeds 20 MiB")
        return data


def read_json(file):
    return json.loads(Path(file).read_text(encoding="utf-8-sig"))


def write_json(file, data):
    file = Path(file)
    file.parent.mkdir(parents=True, exist_ok=True)
    CACHE.mkdir(parents=True, exist_ok=True)
    temporary = CACHE / f"{uuid4().hex}.tmp"
    try:
        temporary.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        temporary.replace(file)
    finally:
        temporary.unlink(missing_ok=True)


def timestamp(value):
    result = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if result.tzinfo is None:
        raise ValueError("Missing time zone")
    return result.timestamp()


def iso(value):
    return datetime.fromtimestamp(value, timezone.utc).isoformat()


def text(fragment):
    node = html.fragment_fromstring(fragment or "", create_parent="div")
    for element in node.xpath(".//script|.//style|.//iframe|.//video|.//audio"):
        element.drop_tree()
    for element in node.xpath(".//p|.//div|.//li|.//h1|.//h2|.//h3|.//h4|.//br|.//tr|.//pre|.//blockquote"):
        element.tail = "\n" + (element.tail or "")
    return "\n".join(line.strip() for line in node.text_content().splitlines() if line.strip())


def save_article(run, item, body):
    if not body.strip():
        raise ValueError("Article body is empty")
    key = hashlib.sha256(item["url"].encode()).hexdigest()[:20]
    file = DOCS / run.name / "articles" / f"{item['source']}-{key}.json"
    write_json(file, {**item, "content": body})
    return {**item, "file": str(file)}


def require_url(url, host):
    parsed = urlparse(url)
    if parsed.scheme != "https" or parsed.netloc != host or parsed.username or parsed.password:
        raise ValueError("Unexpected source URL")
    return url


def read_role_memory(root):
    app = root / "Harmonia"
    directory = app / "runtime/livingmemory"
    if not (directory / "active.json").exists():
        return (app / "memory/memories.json").read_text(encoding="utf-8-sig")
    result = subprocess.run([sys.executable, "-B", str(app / "scripts/livingmemory.py"), "export", str(directory)],
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, encoding="utf-8",
                            timeout=15, check=True, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    return result.stdout


def ask_model(run, name, payload):
    file = run / f"{name}-input.json"
    write_json(file, payload)
    result = subprocess.run(["node", str(SKILL / "scripts/_model.mjs"), str(file)],
                            capture_output=True, text=True, encoding="utf-8", timeout=1800,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if result.returncode:
        raise RuntimeError("News model request failed: " + result.stderr.strip())
    return json.loads(result.stdout)


def collect_articles(run, rows):
    articles, errors = [], []
    for item, body in rows:
        try:
            articles.append(save_article(run, item, body() if callable(body) else body))
        except Exception as error:
            errors.append({"url": item["url"], "error": str(error)})
    return {"articles": articles, "errors": errors}


def source_main(name, collect, acknowledge=None):
    sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=collect.__doc__)
    parser.add_argument("--run", type=Path)
    parser.add_argument("--now", type=float, default=datetime.now(timezone.utc).timestamp())
    parser.add_argument("--morning", action="store_true")
    if acknowledge:
        parser.add_argument("--ack", action="store_true")
    args = parser.parse_args()
    if acknowledge and args.ack:
        if not args.run:
            parser.error("--ack requires --run")
        print(json.dumps(acknowledge(args.run), ensure_ascii=False))
        return
    run = (args.run or CACHE / uuid4().hex).resolve()
    run.mkdir(parents=True, exist_ok=True)
    try:
        result = collect(run, args.now, args.morning)
    except Exception as error:
        result = {"articles": [], "errors": [{"error": str(error)}]}
    result = {"source": name, "started_at": iso(args.now), **result}
    file = run / f"{name}.json"
    write_json(file, result)
    print(json.dumps({"run": str(run), "manifest": str(file), "articles": len(result["articles"]),
                      "errors": result.get("errors", [])}, ensure_ascii=False))
    sys.exit(1 if result.get("errors") else 0)
