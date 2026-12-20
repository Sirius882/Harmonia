"""独立巡视undaily.json中的GitHub release；成功投递后--ack才推进游标。首次仅取最新一条。"""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import json
import re
import sys
from urllib.parse import urljoin
from lxml import etree, html
from _common import SKILL, ROOT, fetch, read_json, write_json, iso, text, save_article, require_url, source_main

STATE = SKILL / "undaily.json"
ATOM = {"a": "http://www.w3.org/2005/Atom"}


def load_github_user(root=ROOT):
    identities = root / "Harmonia/config/local-identities.json"
    if not identities.exists():
        return ""
    data = json.loads(identities.read_text(encoding="utf-8-sig"))
    return str(data.get("githubUser") or "").strip()


GITHUB_USER = load_github_user()

def repo_name(source):
    repo = source["repo"]
    if source.get("kind") != "github-release" or not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo):
        raise ValueError("Invalid GitHub release source")
    if source["url"] != f"https://github.com/{repo}/releases":
        raise ValueError("Release URL does not match repo")
    return repo


def sync_stars(state_file=STATE, get=fetch, github_user=None):
    user = (GITHUB_USER if github_user is None else github_user).strip()
    if not re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?", user):
        raise ValueError("Missing or invalid githubUser in Harmonia/config/local-identities.json")
    repos, url, visited, expected = [], f"https://github.com/{user}?tab=stars", set(), None
    while url:
        if url in visited:
            raise ValueError("GitHub stars pagination made no progress")
        visited.add(url)
        doc = html.fromstring(get(url).decode("utf-8"))
        if expected is None:
            for link in doc.xpath('//a[contains(@href,"tab=stars")]'):
                count = re.search(r"Stars\s*([\d,]+)\b", link.text_content())
                if count:
                    expected = int(count[1].replace(",", ""))
                    break
        found = doc.xpath('//h3/a/@href')
        if not found:
            raise ValueError("GitHub stars unavailable; existing sources preserved")
        repos.extend(link.strip("/") for link in found if re.fullmatch(r"/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", link))
        next_links = doc.xpath('//a[@rel="next" or normalize-space(.)="Next"]/@href')
        url = require_url(urljoin(url, next_links[0]), "github.com") if next_links else None
    if expected is not None and len(set(repos)) != expected:
        raise ValueError("GitHub star count differs from collected repos; source list left unchanged")
    state = read_json(state_file)
    existing = {repo_name(source) for source in state["sources"] if source.get("kind") == "github-release"}
    for repo in dict.fromkeys(repos):
        if repo not in existing:
            state["sources"].append({"kind": "github-release", "repo": repo,
                                     "url": f"https://github.com/{repo}/releases", "last_watch": None})
    write_json(state_file, state)
    return {"starred_repos": len(set(repos)), "sources": len(state["sources"])}


def release_latest(source, get=fetch):
    repo = repo_name(source)
    root = etree.fromstring(get(f"https://github.com/{repo}/releases.atom"), etree.XMLParser(resolve_entities=False, no_network=True))
    if root.tag != "{" + ATOM["a"] + "}feed":
        raise ValueError("Invalid GitHub release feed")
    entries = root.findall("a:entry", ATOM)
    if not entries:
        return None
    entry = entries[0]
    marker = {"id": entry.findtext("a:id", namespaces=ATOM), "updated_at": entry.findtext("a:updated", namespaces=ATOM)}
    if not marker["id"] or not marker["updated_at"]:
        raise ValueError("Release is missing its identity or update time")
    link = entry.find('a:link[@rel="alternate"]', ATOM)
    item = {"source": "github", "title": f"{repo}: {entry.findtext('a:title', namespaces=ATOM)}",
            "url": require_url(link.get("href"), "github.com"), "updated_at": marker["updated_at"], "repo": repo}
    body = text(entry.findtext("a:content", namespaces=ATOM)) or "（此 release 未提供发布说明。）"
    return marker, item, body


def undaily(run, now, state_file=STATE, get=fetch):
    state = read_json(state_file)
    manifest = {"started_at": iso(now), "articles": [], "errors": [], "updates": [], "unchanged": 0}
    def collect(source):
        latest = release_latest(source, get)
        previous = source.get("last_watch")
        if not latest or previous and previous.get("release") == latest[0]:
            return None
        marker, item, body = latest
        return save_article(run, item, body), {"repo": source["repo"], "previous": previous,
                                               "last_watch": {"checked_at": iso(now), "release": marker}}
    with ThreadPoolExecutor(max_workers=4) as pool:
        tasks = [(source, pool.submit(collect, source)) for source in state["sources"] if source.get("kind") == "github-release"]
        for source, task in tasks:
            try:
                result = task.result()
                if result:
                    article, update = result
                    manifest["articles"].append(article)
                    manifest["updates"].append(update)
                else:
                    manifest["unchanged"] += 1
            except Exception as error:
                manifest["errors"].append({"repo": source.get("repo"), "error": str(error)})
    write_json(run / "github_releases.json", manifest)
    return manifest


def acknowledge(run, state_file=STATE):
    manifest = read_json(run / "github_releases.json")
    state = read_json(state_file)
    sources = {repo_name(source): source for source in state["sources"] if source.get("kind") == "github-release"}
    for update in manifest["updates"]:
        source = sources[update["repo"]]
        if source.get("last_watch") not in [update["previous"], update["last_watch"]]:
            raise ValueError("Release cursor changed concurrently; leave the newer cursor intact")
        if not any(Path(article["file"]).is_file() for article in manifest["articles"] if article["repo"] == update["repo"]):
            raise ValueError("Collected release file is missing; do not advance the cursor")
        source["last_watch"] = update["last_watch"]
    write_json(state_file, state)
    return {"acknowledged": len(manifest["updates"])}


def collect(run, now, morning=False):
    result = undaily(run, now)
    return {**result, "ack": True,
            "note": "首次巡视含历史版本；后续只收集变化。" if any(x["previous"] is None for x in result["updates"]) else "本次为增量巡视，无变化的release已略过。"}


if __name__ == "__main__":
    if sys.argv[1:] == ["--sync-stars"]:
        print(json.dumps(sync_stars()))
    else:
        source_main("github_releases", collect, acknowledge)
