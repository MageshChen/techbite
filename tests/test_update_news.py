import importlib.util
import json
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch


MODULE_PATH = Path(__file__).resolve().parents[1] / "scripts" / "update-news.py"
SPEC = importlib.util.spec_from_file_location("update_news", MODULE_PATH)
update_news = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = update_news
SPEC.loader.exec_module(update_news)


class NewsParsingTests(unittest.TestCase):
    def test_parses_rss_and_normalizes_published_date(self):
        source = update_news.Source("Example", "Python", "https://example.test/feed")
        xml = b"""<rss><channel><item>
          <title>  Python update </title>
          <description><![CDATA[<p>A &amp; B update</p>]]></description>
          <link>https://example.test/post?utm_source=feed&amp;id=4#top</link>
          <pubDate>Tue, 03 Dec 2024 10:30:00 +0200</pubDate>
        </item></channel></rss>"""
        items = update_news.parse_feed(xml, source, "2024-12-03T08:30:00Z")
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["title"], "Python update")
        self.assertEqual(items[0]["summary"], "A & B update")
        self.assertEqual(items[0]["sourceUrl"], "https://example.test/post?id=4")
        self.assertEqual(items[0]["publishedAt"], "2024-12-03T08:30:00Z")
        self.assertEqual(len(items[0]["id"]), 20)

    def test_deduplicates_by_canonical_url(self):
        first = {
            "title": "First",
            "summary": "Summary",
            "category": "AI",
            "source": "Source",
            "sourceUrl": "https://example.test/story?utm_campaign=x&id=3#part",
            "publishedAt": "2024-01-01T00:00:00Z",
            "fetchedAt": "2024-01-02T00:00:00Z",
        }
        second = dict(first, sourceUrl="https://EXAMPLE.test/story?id=3")
        normalized = [update_news.validate_article(item) for item in (first, second)]
        self.assertEqual(normalized[0]["sourceUrl"], normalized[1]["sourceUrl"])
        self.assertEqual(normalized[0]["id"], normalized[1]["id"])

    def test_rejects_bad_urls_dates_and_incomplete_records(self):
        base = {
            "title": "Title",
            "summary": "Summary",
            "category": "AI",
            "source": "Source",
            "sourceUrl": "https://example.test/story",
            "publishedAt": "2024-01-01T00:00:00Z",
            "fetchedAt": "2024-01-02T00:00:00Z",
        }
        for key, value in (
            ("sourceUrl", "javascript:alert(1)"),
            ("sourceUrl", "https:///missing-host"),
            ("sourceUrl", "http://example.test/story"),
            ("publishedAt", "not-a-date"),
            ("summary", ""),
        ):
            with self.subTest(key=key, value=value):
                with self.assertRaises(ValueError):
                    update_news.validate_article(dict(base, **{key: value}))

    def test_skips_malformed_items_in_feed(self):
        source = update_news.Source("Example", "AI", "https://example.test/feed")
        xml = b"""<rss><channel><item><title>Invalid date</title><description>Summary</description>
        <link>https://example.test/x</link><pubDate>never</pubDate></item></channel></rss>"""
        self.assertEqual(update_news.parse_feed(xml, source, "2024-01-02T00:00:00Z"), [])

    def test_parses_cisa_and_github_security_advisories(self):
        source = update_news.Source("Security", "Security", "https://example.test/advisories")
        fetched_at = "2024-01-03T00:00:00Z"
        kev = {
            "vulnerabilities": [{
                "cveID": "CVE-2024-1234",
                "vulnerabilityName": "Example flaw",
                "shortDescription": "A verified security issue.",
                "dateAdded": "2024-01-02",
            }]
        }
        ghsa = [{
            "ghsa_id": "GHSA-abcd-efgh-ijkl",
            "summary": "Another security issue",
            "description": "Detailed description",
            "html_url": "https://github.com/advisories/GHSA-abcd-efgh-ijkl",
            "published_at": "2024-01-01T00:00:00Z",
            "withdrawn_at": None,
        }]
        cisa_articles = update_news.parse_cisa_kev(json.dumps(kev).encode(), source, fetched_at)
        ghsa_articles = update_news.parse_github_advisories(json.dumps(ghsa).encode(), source, fetched_at)
        self.assertIn("CVE-2024-1234", cisa_articles[0]["title"])
        self.assertEqual(cisa_articles[0]["publishedAt"], "2024-01-02T00:00:00Z")
        self.assertEqual(ghsa_articles[0]["sourceUrl"], ghsa[0]["html_url"])


class NewsPersistenceTests(unittest.TestCase):
    def test_loads_only_explicitly_supported_and_repository_approved_sources(self):
        config = {
            "schemaVersion": 1,
            "technologies": [{
                "name": "Example AI",
                "category": "AI Development Tools",
                "approvedAt": "2026-12-23T12:00:00Z",
                "sources": [{
                    "type": "GitHub releases",
                    "url": "https://api.github.com/repos/example/project/releases?per_page=10",
                    "approvedAt": "2026-12-23T12:00:00Z",
                }, {
                    "type": "Official product website",
                    "url": "https://example.org/",
                    "approvedAt": "2026-12-23T12:00:00Z",
                }],
            }],
        }
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "approved-technologies.json"
            path.write_text(json.dumps(config), encoding="utf-8")
            sources = update_news.load_approved_sources(path)
            self.assertEqual(len(sources), 1)
            self.assertEqual(sources[0].kind, "github")
            self.assertEqual(sources[0].category, "AI Development Tools")

            config["technologies"][0]["sources"][0]["url"] = "https://127.0.0.1/repos/example/project/releases"
            path.write_text(json.dumps(config), encoding="utf-8")
            with self.assertRaises(ValueError):
                update_news.load_approved_sources(path)

            config["schemaVersion"] = 99
            path.write_text(json.dumps(config), encoding="utf-8")
            with self.assertRaises(ValueError):
                update_news.load_approved_sources(path)

    def test_all_failed_sources_preserve_existing_news(self):
        now = datetime(2024, 1, 2, tzinfo=timezone.utc)
        existing = {
            "fetchedAt": "2024-01-01T00:00:00Z",
            "articles": [{
                "id": "old",
                "title": "Existing",
                "summary": "Keep me",
                "category": "AI",
                "source": "Example",
                "sourceUrl": "https://example.test/old",
                "publishedAt": "2023-12-31T00:00:00Z",
                "fetchedAt": "2024-01-01T00:00:00Z",
            }],
        }
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "news.json"
            path.write_text(json.dumps(existing), encoding="utf-8")

            def failing_fetcher(source, fetched_at):
                raise OSError("offline")

            with patch.object(update_news, "SOURCES", (update_news.Source("Offline", "AI", "https://example.test/feed"),)):
                with self.assertRaises(RuntimeError):
                    update_news.update_news(path, failing_fetcher, now)
            self.assertEqual(json.loads(path.read_text(encoding="utf-8")), existing)

    def test_merges_and_deduplicates_successful_results_with_existing_news(self):
        now = datetime(2024, 1, 2, tzinfo=timezone.utc)
        existing_article = {
            "id": "old",
            "title": "Old title",
            "summary": "Existing article",
            "category": "AI",
            "source": "Example",
            "sourceUrl": "https://example.test/story?utm_source=old",
            "publishedAt": "2024-01-01T00:00:00Z",
            "fetchedAt": "2024-01-01T00:00:00Z",
        }
        fresh_article = dict(
            existing_article,
            title="Duplicate title",
            sourceUrl="https://example.test/story",
            fetchedAt="2024-01-02T00:00:00Z",
        )
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "news.json"
            path.write_text(json.dumps({"fetchedAt": "2024-01-01T00:00:00Z", "articles": [existing_article]}), encoding="utf-8")

            def successful_fetcher(source, fetched_at):
                return [update_news.validate_article(dict(fresh_article, fetchedAt=fetched_at))]

            with patch.object(update_news, "SOURCES", (update_news.Source("Example", "AI", "https://example.test/feed"),)):
                self.assertEqual(update_news.update_news(path, successful_fetcher, now), 1)
            saved = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(saved["fetchedAt"], "2024-01-02T00:00:00Z")
            self.assertEqual(len(saved["articles"]), 1)
            self.assertEqual(saved["articles"][0]["title"], "Old title")


if __name__ == "__main__":
    unittest.main()
