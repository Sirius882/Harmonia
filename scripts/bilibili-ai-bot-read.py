"""Run the upstream BiliBot public Bangumi readers in the Harmonia host."""
import asyncio
import json
from pathlib import Path
import re
import sys
from types import SimpleNamespace
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener

APP = Path(__file__).resolve().parents[1]
UPSTREAM = APP / "vendor" / "bilibili-ai-bot-native"
HOST = "https://api.bilibili.com"
PATHS = {"/x/web-interface/nav", "/x/web-interface/wbi/search/type", "/pgc/view/web/season",
         "/pgc/web/timeline", "/pgc/web/timeline/v2", "/pgc/web/rank/list", "/pgc/season/rank/web/list"}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


class PublicTransport:
    def __init__(self):
        self.status = None
        self.opener = build_opener(NoRedirect())

    def get(self, url, params):
        if not url.startswith(HOST + "/") or url[len(HOST):] not in PATHS:
            raise ValueError("Unexpected Bilibili endpoint")
        query = "?" + urlencode(params) if params else ""
        request = Request(url + query, method="GET", headers={
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
            "Referer": "https://www.bilibili.com/", "Accept": "application/json",
        })
        with self.opener.open(request, timeout=7) as response:
            body = response.read(4_194_305)
            if len(body) > 4_194_304:
                raise ValueError("Oversized Bilibili response")
            decoded = body.decode("utf-8")
            self.status = json.loads(decoded).get("code")
            return decoded

    async def _http_get_text(self, url, params=None, **_kwargs):
        self.status = None
        return await asyncio.to_thread(self.get, url, params), None

    async def _http_get(self, url, params=None):
        text, _ = await self._http_get_text(url, params)
        return json.loads(text), None


def load_reader(transport):
    if not (UPSTREAM / "metadata.yaml").is_file():
        raise FileNotFoundError("BiliBot sources missing")

    sys.path.insert(0, str(UPSTREAM))
    from core.infra.bili.bangumi import BiliBangumi as reader
    from core.infra.bili.wbi import BiliWbi as signer
    state = SimpleNamespace(bili_http=transport)
    state.bili_wbi = signer(state)
    return reader(state)


async def run(action, raw, transport=None):
    transport = transport if transport is not None else PublicTransport()
    api = load_reader(transport)
    if action == "bangumi-search" and 1 <= len(raw) <= 80:
        value = await api.search_bilibili_bangumi(raw, ps=5)
    elif action == "bangumi-detail" and (target := re.fullmatch(r"(ss|ep)([1-9]\d{0,9})", raw)):
        value = await api.get_bangumi_detail(**{("season_id" if target[1] == "ss" else "ep_id"): int(target[2])})
        if value and len(value["episodes"]) > 24:
            value["episodes_returned"] = 24
            value["episodes_total"] = len(value["episodes"])
            value["episodes"] = value["episodes"][:24]
    elif action == "bangumi-timeline" and not raw:
        value = await api.get_bangumi_timeline(day_before=0, day_after=6)
    elif action == "bangumi-rank" and not raw:
        value = await api.get_bangumi_trending(season_type=1)
    else:
        return {"ok": False, "text": "用 keyword 指定番剧名；详情用 bv 传 ss 或 ep 加数字；新番时间表和排行无需参数。"}
    if transport.status != 0 or value is None:
        return {"ok": False, "text": "B站公开番剧接口暂不可用或未找到番剧。"}
    if isinstance(value, list) and len(value) > 60:
        value = {"total": len(value), "entries": value[:60]}
    return {"ok": True, "text": json.dumps(value, ensure_ascii=False, separators=(",", ":"))}


if __name__ == "__main__":
    try:
        result = asyncio.run(run(*sys.argv[1:]))
    except Exception:
        result = {"ok": False, "text": "B站 AI Bot 番剧查询暂不可用。"}
    print(json.dumps(result, ensure_ascii=True))
