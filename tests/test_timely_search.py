import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parents[2]
import sys
from datetime import datetime, timezone
sys.path.insert(0, str(ROOT / "Harmonia/skills/timely-search/scripts"))
import _common as common
import ign
import cls
import qbit
import github_releases as github
import gpu_daily
NOW = common.timestamp("2026-11-12T12:00:00Z")


def encode(value):
    return json.dumps(value).encode()


def feed(entries):
    return (f'<feed xmlns="http://www.w3.org/2005/Atom">{entries}</feed>').encode()


def release(title="v1", updated="2026-11-12T12:00:00Z"):
    return feed(f'<entry><id>{title}</id><updated>{updated}</updated><title>{title}</title>'
                f'<link rel="alternate" href="https://github.com/a/b/releases/tag/{title}"/>'
                '<content type="html">&lt;p&gt;Complete notes&lt;/p&gt;</content></entry>')


class TimelySearchTests(unittest.TestCase):
    def setUp(self):
        (ROOT / ".cache").mkdir(exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(dir=ROOT / ".cache", prefix="timely-test-")
        self.addCleanup(self.temporary.cleanup)
        self.run_dir = Path(self.temporary.name)
        self.addCleanup(patch.stopall)
        patch.object(common, 'CACHE', self.run_dir / '.cache').start()
        patch.object(common, 'DOCS', self.run_dir / 'docs').start()
        self.state_file = self.run_dir / "undaily.json"
        common.write_json(self.state_file, {"sources": [{"kind": "github-release", "repo": "a/b",
                              "url": "https://github.com/a/b/releases", "last_watch": None}]})

    def test_article_body_and_metadata_have_separate_skill_local_directories(self):
        run = common.CACHE / 'run-id'
        item = {'source': 'fixture', 'url': 'https://example.com/news'}
        saved = common.save_article(run, item, 'full article')
        self.assertEqual(Path(saved['file']).parent, common.DOCS / 'run-id/articles')
        self.assertEqual(common.read_json(saved['file'])['content'], 'full article')
        self.assertFalse((run / 'articles').exists())

    def test_cls_strict_thresholds_and_precise_age(self):
        for age, reads, expected in [(12, 250001, True), (12, 250000, False), (12.0001, 9999999, False),
                                     (6, 250000, False), (6, 250001, True), (5, 200000, False),
                                     (5, 200001, True), (0.25, 10000, False), (0.25, 10001, True),
                                     (0, 10000, False), (-1, 9999999, False), (2, "9999999", False),
                                     (1, float("inf"), False), (1, True, False)]:
            with self.subTest(age=age, reads=reads):
                self.assertEqual(cls.cls_selected(NOW - age * 3600, reads, NOW), expected)

    def test_twelve_hour_window_and_timezone(self):
        self.assertTrue(ign.recent(NOW - 43200, NOW))
        self.assertTrue(ign.recent(NOW, NOW))
        self.assertFalse(ign.recent(NOW - 43201, NOW))
        self.assertFalse(ign.recent(NOW + 1, NOW))
        self.assertEqual(NOW, common.timestamp("2026-11-12T20:00:00+08:00"))
        with self.assertRaises(ValueError):
            common.timestamp("2026-11-12T20:00:00")

    def test_ign_only_recent_text_titles_without_body_downloads(self):
        def entry(key, age, category="新闻"):
            date = datetime.fromtimestamp(NOW - age * 3600, timezone.utc)
            return (f'<item><title>{key}</title><link>https://www.ign.com.cn/game/{key}/story</link>'
                    f'<pubDate>{date.strftime("%a, %d %b %Y %H:%M:%S +0000")}</pubDate>'
                    f'<category>{category}</category><description>DO NOT SEND THIS TO MODEL</description></item>')
        rss = ("<rss><channel>" + entry("recent", 1) + entry("video", 2, "视频") + entry("edge", 12)
               + entry("old", 13) + entry("future", -1) + "</channel></rss>").encode()
        calls = []
        candidates = ign.ign_titles(NOW, lambda url: calls.append(url) or rss)
        self.assertEqual([x["title"] for x in candidates], ["recent", "edge"])
        self.assertEqual(calls, ["https://www.ign.com.cn/feed.xml"])
        self.assertNotIn("DO NOT SEND", json.dumps(candidates))
        with self.assertRaisesRegex(ValueError, "cover"):
            ign.ign_titles(NOW, lambda url: ("<rss><channel>" + entry("recent", 1) + "</channel></rss>").encode())

    def test_ign_rejects_non_boolean_or_misaligned_decisions_before_network(self):
        candidates = [{"source": "ign", "title": "a", "url": "https://www.ign.com.cn/a/1/news"},
                      {"source": "ign", "title": "b", "url": "https://www.ign.com.cn/b/2/news"}]
        common.write_json(self.run_dir / "ign.json", {"ign_candidates": candidates, "articles": []})
        calls = []
        get = lambda url: calls.append(url) or b'<div class="articleBody"><p>Full article</p></div>'
        for invalid in [[True], ["true", False], [1, False], {"a": True}, [True, None]]:
            with self.assertRaises(ValueError):
                ign.fetch_ign(self.run_dir, invalid, get)
        self.assertEqual(calls, [])
        result = ign.fetch_ign(self.run_dir, [True, False], get)
        self.assertEqual(calls, [candidates[0]["url"]])
        self.assertEqual(common.read_json(result["articles"][0]["file"])["content"], "Full article")
        ign.fetch_ign(self.run_dir, [True, False], get)
        self.assertEqual(len(calls), 1)
        with self.assertRaises(ValueError):
            ign.fetch_ign(self.run_dir, [False, True], get)

    def test_cls_pagination_ignores_old_recommendations_and_deduplicates(self):
        def row(key, age):
            return {"id": key, "ctime": NOW - age * 3600, "reading_num": 900000, "title": str(key)}
        pages = [[row(1, 24), row(2, 1)], [row(2, 1), row(3, 5), row(4, 12), row(5, 13)]]
        calls = []
        def get(url):
            calls.append(url)
            return encode({"errno": 0, "data": pages[len(calls) - 1]})
        result = cls.cls_articles(NOW, get)
        self.assertEqual([x["title"] for x in result], ["2", "3", "4"])
        self.assertEqual(len(calls), 2)
        query = parse_qs(urlparse(calls[0]).query, keep_blank_values=True)
        self.assertRegex(query["sign"][0], r"^[0-9a-f]{32}$")
        with self.assertRaisesRegex(ValueError, "signature"):
            cls.cls_articles(NOW, lambda url: encode({"errno": "10012"}))

    def test_qbit_uses_gmt_and_keeps_all_recent_bodies(self):
        rows = [{"id": i, "date_gmt": date, "link": f"https://www.qbitai.com/{i}.html",
                 "title": {"rendered": "AI &amp; News"}, "content": {"rendered": "<p>Full <b>body</b></p>"}}
                for i, date in enumerate(["2026-11-12T12:00:01", "2026-11-12T00:00:00", "2026-11-11T23:59:59"])]
        result = qbit.qbit_articles(NOW, lambda url: encode(rows))
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0][0]["published_at"], "2026-11-12T00:00:00+00:00")
        self.assertEqual(result[0][0]["title"], "AI & News")
        self.assertEqual(result[0][1], "Full body")

    def test_cls_keywords_bypass_ai_after_the_numeric_filter(self):
        keywords = ['黄金', 'AI', '特朗普', '美联储', '央行', 'Anthropic', 'OpenAI', '马斯克', '黄仁勋', 'NVIDIA', '谷歌']
        for keyword in keywords + ['anthropic', 'openai', 'nvidia', 'Ai']:
            self.assertTrue(cls.KEYWORDS.search(f'{keyword}发布最新消息'))
        rows = [{"source": "cls", "title": f'{keyword}发布最新消息', "url": f'https://www.cls.cn/detail/{i}'} for i, keyword in enumerate(keywords)]
        with patch.object(cls, 'cls_articles', return_value=rows) as numeric, \
             patch.object(cls, 'ask_model') as model, patch.object(cls, 'cls_body', return_value='full body') as body:
            result = cls.collect(self.run_dir, NOW)
        numeric.assert_called_once_with(NOW)
        model.assert_not_called()
        self.assertEqual(body.call_count, len(rows))
        self.assertEqual(result['keyword_passed'], len(rows))
        self.assertEqual(result['ai_passed'], 0)

    def test_cls_only_pending_titles_go_to_ai_and_only_passed_bodies_are_read(self):
        rows = [{"source": "cls", "title": title, "url": f'https://www.cls.cn/detail/{i}'} for i, title in enumerate([
            '黄金上涨', '美国国会公布新预算方案', '某公司普通业绩快报'])]
        common.write_json(self.run_dir / 'Harmonia/memory/memories.json', {'facts': ['memory marker']})
        expected_memory = (self.run_dir / 'Harmonia/memory/memories.json').read_text(encoding='utf-8')
        def model(run, name, payload):
            self.assertEqual(name, 'cls')
            self.assertEqual(payload, {
                'kind': 'titles',
                'source': 'cls',
                'memory': expected_memory,
                'task': cls.TASK,
                'titles': [item['title'] for item in rows[1:]],
            })
            body.assert_not_called()
            return ['true', 'false']
        with patch.object(cls, 'ROOT', self.run_dir), patch.object(cls, 'cls_articles', return_value=rows), \
             patch.object(cls, 'ask_model', side_effect=model) as ai, patch.object(cls, 'cls_body', return_value='full body') as body:
            result = cls.collect(self.run_dir, NOW)
            self.assertEqual([item['title'] for item in result['articles']], [item['title'] for item in rows[:2]])
            self.assertEqual([call.args[0] for call in body.call_args_list], rows[:2])
            self.assertEqual(result['cls_decisions'], [True, True, False])
            self.assertEqual(result['ai_passed'], 1)
            cls.collect(self.run_dir, NOW)
            ai.assert_called_once()
            self.assertEqual(body.call_count, 2, 'Retry must reuse decisions and full articles')

    def test_cls_ai_failure_or_invalid_output_keeps_keyword_passes_and_retries_pending(self):
        rows = [{"source": "cls", "title": title, "url": f'https://www.cls.cn/detail/{i}'} for i, title in enumerate([
            'OpenAI发布模型', '美国国务院发布新声明'])]
        common.write_json(self.run_dir / 'Harmonia/memory/memories.json', {'facts': []})
        for invalid in [RuntimeError('offline'), ['yes'], [True], ['true', 'false'], 'true']:
            with self.subTest(invalid=invalid):
                (self.run_dir / 'cls.json').unlink(missing_ok=True)
                kwargs = {'side_effect': invalid} if isinstance(invalid, Exception) else {'return_value': invalid}
                with patch.object(cls, 'ROOT', self.run_dir), patch.object(cls, 'cls_articles', return_value=rows), \
                     patch.object(cls, 'ask_model', **kwargs), patch.object(cls, 'cls_body', return_value='full body') as body:
                    result = cls.collect(self.run_dir, NOW)
                self.assertEqual(result['cls_decisions'], [True, None])
                self.assertEqual(len(result['errors']), 1)
                body.assert_called_once_with(rows[0])
        with patch.object(cls, 'ROOT', self.run_dir), patch.object(cls, 'ask_model', return_value=['true']), \
             patch.object(cls, 'cls_body', return_value='full body') as body:
            result = cls.collect(self.run_dir, NOW)
        body.assert_called_once_with(rows[1])
        self.assertEqual(len(result['articles']), 2)
        self.assertEqual(result['errors'], [])

    def test_qbit_paginates_and_reports_repeated_pages(self):
        def row(key, date="2026-11-12T11:00:00"):
            return {"id": key, "date_gmt": date, "link": f"https://www.qbitai.com/{key}.html",
                    "title": {"rendered": "title"}, "content": {"rendered": "body"}}
        pages = [[row(i) for i in range(100)], [row(100), row(101, "2026-11-11T00:00:00")]]
        calls = []
        result = qbit.qbit_articles(NOW, lambda url: calls.append(url) or encode(pages[len(calls) - 1]))
        self.assertEqual(len(result), 101)
        self.assertIn("page=2", calls[1])
        with self.assertRaisesRegex(ValueError, "repeated"):
            qbit.qbit_articles(NOW, lambda url: encode(pages[0]))

    def test_source_failure_is_independent_and_empty_body_keeps_other_articles(self):
        rows = [({"source": "qbit", "url": "https://www.qbitai.com/1.html"}, "body"),
                ({"source": "qbit", "url": "https://www.qbitai.com/2.html"}, "")]
        with patch.object(ign, "ign_titles", side_effect=OSError("offline")), \
             patch.object(qbit, "qbit_articles", return_value=rows):
            with self.assertRaises(OSError):
                ign.collect(self.run_dir, NOW)
            result = qbit.collect(self.run_dir, NOW)
        self.assertEqual(len(result["articles"]), 1)
        self.assertEqual(len(result["errors"]), 1)
        self.assertIn("empty", result["errors"][0]["error"])

    def test_ign_input_prefix_order_and_boolean_contract(self):
        inputs = ign.decision_inputs('memory bytes', [{"title": "title A"}, {"title": "title B"}])
        self.assertEqual(inputs, {
            'kind': 'titles',
            'source': 'ign',
            'memory': 'memory bytes',
            'task': ign.TASK,
            'titles': ['title A', 'title B'],
        })
        self.assertEqual(ign.parse_decisions(['true', 'false'], 2), [True, False])
        for invalid in [[True], ['true', '0'], ['[true]'], ['```true```'], 'true', ['true\n']]:
            with self.assertRaises(ValueError):
                ign.parse_decisions(invalid, 1)

    def test_ign_does_not_fetch_bodies_until_all_decisions_are_valid(self):
        candidates = [{"source": "ign", "title": "title A", "url": "https://www.ign.com.cn/a/1/news"}]
        common.write_json(self.run_dir / "Harmonia/memory/memories.json", {"facts": []})
        with patch.object(ign, "ROOT", self.run_dir), \
             patch.object(ign, "ign_titles", return_value=candidates), \
             patch.object(ign, "ask_model", return_value=['yes']), \
             patch.object(ign, "fetch_ign") as download:
            with self.assertRaises(ValueError):
                ign.collect(self.run_dir, NOW)
            download.assert_not_called()

    def test_release_adapter_ignores_and_preserves_other_source_kinds(self):
        state = common.read_json(self.state_file)
        other = {"kind": "other", "url": "https://example.com/feed", "last_watch": "kept"}
        state["sources"].append(other)
        common.write_json(self.state_file, state)
        calls = []
        result = github.undaily(self.run_dir, NOW, self.state_file, lambda url: calls.append(url) or release())
        self.assertEqual(len(calls), 1)
        self.assertEqual(result["errors"], [])
        github.acknowledge(self.run_dir, self.state_file)
        self.assertEqual(common.read_json(self.state_file)["sources"][1], other)

    def test_ign_retry_reuses_saved_title_decisions_and_full_articles(self):
        item = {"source": "ign", "title": "title A", "url": "https://www.ign.com.cn/a/1/news"}
        saved = common.save_article(self.run_dir, item, 'already fetched')
        common.write_json(self.run_dir / "ign.json", {"ign_candidates": [item], "ign_decisions": [True], "articles": [saved]})
        with patch.object(ign, "ign_titles") as titles, patch.object(ign, "ask_model") as model:
            self.assertEqual(ign.collect(self.run_dir, NOW)["articles"], [saved])
            titles.assert_not_called()
            model.assert_not_called()

    def test_video_source_is_skipped_at_night(self):
        with patch.object(gpu_daily, "ask_model") as model:
            self.assertEqual(gpu_daily.collect(self.run_dir, NOW), {"articles": [], "errors": []})
            model.assert_not_called()

    def test_gpu_daily_pulls_latest_episode_from_space_url_without_search(self):
        calls = []
        payload = {
            "code": 0,
            "data": {
                "meta": {"mid": 22697887, "season_id": 2565297},
                "archives": [
                    {"bvid": "BV1older", "title": "旧一期", "pubdate": 1796137200, "duration": 120},
                    {"bvid": "BV1latest", "title": "最新一期｜显卡日报", "pubdate": 1796223600, "duration": 126},
                ],
            },
        }
        video = gpu_daily.latest_video(gpu_daily.DEFAULT_URL, lambda url: calls.append(url) or encode(payload))
        self.assertIn("seasons_archives_list", calls[0])
        self.assertIn("mid=22697887", calls[0])
        self.assertIn("season_id=2565297", calls[0])
        self.assertIn("sort_reverse=true", calls[0])
        self.assertEqual(video["bvid"], "BV1latest")
        self.assertEqual(video["url"], "https://www.bilibili.com/video/BV1latest")
        self.assertEqual(video["published_bjt"], "2026-12-02 23:00")

        series_calls = []
        series = gpu_daily.latest_video(
            "https://space.bilibili.com/22697887/lists/999?type=series",
            lambda url: series_calls.append(url) or encode({"code": 0, "data": {"archives": [
                {"bvid": "BV1series", "title": "系列最新", "pubdate": 1796223600, "duration": 90}
            ]}}),
        )
        self.assertIn("x/series/archives", series_calls[0])
        self.assertEqual(series["bvid"], "BV1series")

        with patch.object(gpu_daily, "latest_video", return_value=video) as fetch_latest, \
             patch.object(gpu_daily, "ask_model", return_value="已核验BV1latest并完成转写总结") as model:
            result = gpu_daily.collect(self.run_dir, NOW, morning=True)
        fetch_latest.assert_called_once_with(gpu_daily.DEFAULT_URL)
        prompt = model.call_args.args[2]["prompt"]
        self.assertIn("BV1latest", prompt)
        self.assertIn("禁止使用bili_watch search检索", prompt)
        self.assertEqual(result["errors"], [])
        self.assertEqual(result["articles"][0]["url"], "https://www.bilibili.com/video/BV1latest")
        self.assertEqual(result["articles"][0]["bvid"], "BV1latest")
        self.assertEqual(result["articles"][0]["title"], "最新一期｜显卡日报")

        for bad_url in ["https://example.com/22697887/lists/1", "https://space.bilibili.com/22697887/lists/1?type=other"]:
            with self.assertRaises(ValueError):
                gpu_daily.bili_api_url(bad_url)
        for bad_payload in [
            {"code": -352, "message": "risk"},
            {"code": 0, "data": {"meta": {"mid": 999}, "archives": [{"bvid": "BV1a", "pubdate": 1}]}},
            {"code": 0, "data": {"meta": {"mid": 22697887}, "archives": []}},
            {"code": 0, "data": {"meta": {"mid": 22697887}, "archives": [{"bvid": "bad", "pubdate": 1}]}},
        ]:
            with self.assertRaises(ValueError):
                gpu_daily.latest_video(gpu_daily.DEFAULT_URL, lambda url: encode(bad_payload))

    def test_release_collection_ack_and_updates(self):
        before = self.state_file.read_bytes()
        result = github.undaily(self.run_dir, NOW, self.state_file, lambda url: release())
        self.assertEqual(len(result["articles"]), 1)
        self.assertEqual(self.state_file.read_bytes(), before, "Fetching must not advance a cursor")
        github.acknowledge(self.run_dir, self.state_file)
        result = github.undaily(self.run_dir, NOW, self.state_file, lambda url: release())
        self.assertEqual(result["unchanged"], 1)
        self.assertEqual(result["articles"], [])
        changed = github.undaily(self.run_dir, NOW, self.state_file, lambda url: release(updated="2026-11-13T00:00:00Z"))
        self.assertEqual(len(changed["articles"]), 1, "Edits to the latest release count as updates")

    def test_release_empty_and_failed_feeds_do_not_advance_state(self):
        before = self.state_file.read_bytes()
        result = github.undaily(self.run_dir, NOW, self.state_file, lambda url: feed(""))
        self.assertEqual(result["unchanged"], 1)
        self.assertEqual(result["errors"], [])
        result = github.undaily(self.run_dir, NOW, self.state_file, lambda url: b"<html>blocked</html>")
        self.assertEqual(len(result["errors"]), 1)
        self.assertEqual(self.state_file.read_bytes(), before)

    def test_ack_preserves_newer_cursors_and_rejects_missing_files(self):
        result = github.undaily(self.run_dir, NOW, self.state_file, lambda url: release())
        Path(result["articles"][0]["file"]).unlink()
        with self.assertRaisesRegex(ValueError, "missing"):
            github.acknowledge(self.run_dir, self.state_file)
        result = github.undaily(self.run_dir, NOW, self.state_file, lambda url: release())
        state = common.read_json(self.state_file)
        state["sources"][0]["last_watch"] = {"release": {"id": "newer"}}
        common.write_json(self.state_file, state)
        with self.assertRaisesRegex(ValueError, "concurrently"):
            github.acknowledge(self.run_dir, self.state_file)
        self.assertEqual(common.read_json(self.state_file), state)

    def test_stars_pages_add_only_and_preserve_cursors(self):
        state = common.read_json(self.state_file)
        state["sources"][0]["last_watch"] = {"release": {"id": "kept"}}
        common.write_json(self.state_file, state)
        pages = [b'<h3><a href="/a/b">a/b</a></h3><a rel="next" href="/example-user?tab=stars&amp;page=2">Next</a>',
                 b'<h3><a href="/c/d">c/d</a></h3>']
        calls = []
        result = github.sync_stars(self.state_file, lambda url: calls.append(url) or pages[len(calls) - 1], github_user="example-user")
        self.assertEqual(result, {"starred_repos": 2, "sources": 2})
        self.assertIn("page=2", calls[1])
        self.assertEqual(common.read_json(self.state_file)["sources"][0], state["sources"][0])
        before = self.state_file.read_bytes()
        with self.assertRaises(ValueError):
            github.sync_stars(self.state_file, lambda url: b"<html>rate limited</html>")
        self.assertEqual(self.state_file.read_bytes(), before)

    def test_stars_count_mismatch_does_not_save_a_partial_seed(self):
        before = self.state_file.read_bytes()
        partial = b'<a href="/example-user?tab=stars">Stars 22</a><h3><a href="/a/b">a/b</a></h3>'
        with self.assertRaisesRegex(ValueError, "count differs"):
            github.sync_stars(self.state_file, lambda url: partial, github_user="example-user")
        self.assertEqual(self.state_file.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
