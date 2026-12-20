"""量子位资讯：收集近12小时全部文章及全文。"""
import json
from urllib.parse import urlencode
from _common import HOUR, fetch, timestamp, iso, text, require_url, collect_articles, source_main

def recent(published, now):
    return 0 <= now - published <= 12 * HOUR


def qbit_articles(now, get=fetch):
    items, seen, page = [], set(), 1
    while True:
        query = urlencode({"categories": 21, "per_page": 100, "page": page, "orderby": "date", "order": "desc",
                           "_fields": "id,date_gmt,link,title,content"})
        batch = json.loads(get("https://www.qbitai.com/wp-json/wp/v2/posts?" + query))
        if not isinstance(batch, list):
            raise ValueError("Qbit WordPress response unavailable")
        for row in batch:
            if row["id"] in seen:
                raise ValueError("Qbit pagination repeated a post; recollect to avoid missing updates")
            seen.add(row["id"])
            published = timestamp(row["date_gmt"] + "+00:00")
            if recent(published, now):
                items.append(({"source": "qbit", "title": text(row["title"]["rendered"]),
                               "url": require_url(row["link"], "www.qbitai.com"), "published_at": iso(published)},
                              text(row["content"]["rendered"])))
        if len(batch) < 100 or timestamp(batch[-1]["date_gmt"] + "+00:00") < now - 12 * HOUR:
            return items
        page += 1


def collect(run, now, morning=False):
    return collect_articles(run, qbit_articles(now))


if __name__ == "__main__":
    source_main("qbit", collect)
