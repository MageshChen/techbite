#!/usr/bin/env python3
"""Fetch, validate, and persist the TechBite dynamic news feed."""

from __future__ import annotations

import concurrent.futures
import email.utils
import hashlib
import html
import json
import os
import re
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Callable


ROOT = Path(__file__).resolve().parents[1]
NEWS_PATH = ROOT / "data" / "news.json"
MAX_ARTICLES = 300
MAX_PER_CATEGORY = 30
TIMEOUT_SECONDS = 20
USER_AGENT = "TechBite-News-Bot/1.0 (+https://github.com/MageshChen/techbite)"
TRACKING_PARAMETERS = {
    "fbclid",
    "gclid",
    "mc_cid",
    "mc_eid",
    "ref_src",
    "ref_url",
}


@dataclass(frozen=True)
class Source:
    name: str
    category: str
    url: str
    kind: str = "rss"


SOURCES = (
    Source("Inside Java", "Java", "https://inside.java/feed.xml"),
    Source("Spring Blog", "Spring", "https://spring.io/blog.atom"),
    Source("Python Insider", "Python", "https://blog.python.org/feeds/posts/default?alt=rss"),
    Source("Angular Blog", "Angular", "https://blog.angular.dev/feed"),
    Source("React Blog", "React", "https://react.dev/rss.xml"),
    Source("AWS What's New", "Cloud", "https://aws.amazon.com/new/feed/"),
    Source("Azure Blog", "Cloud", "https://azure.microsoft.com/en-us/blog/feed/"),
    Source("Google Cloud Blog", "Cloud", "https://cloudblog.withgoogle.com/rss/"),
    Source("Kubernetes Blog", "DevOps", "https://kubernetes.io/feed.xml"),
    Source("GitHub Changelog", "DevOps", "https://github.blog/changelog/feed/"),
    Source("OpenAI News", "AI", "https://openai.com/news/rss.xml"),
    Source("Google AI Blog", "AI", "https://blog.google/technology/ai/rss/"),
    Source("CISA KEV Catalog", "Security", "https://raw.githubusercontent.com/cisagov/kev-data/main/known_exploited_vulnerabilities.json", "cisa-kev"),
    Source("GitHub Security Advisories", "Security", "https://api.github.com/advisories?per_page=30", "github-advisories"),
    Source("Python Releases", "Python", "https://api.github.com/repos/python/cpython/releases?per_page=10", "github"),
    Source("Spring Boot Releases", "Spring", "https://api.github.com/repos/spring-projects/spring-boot/releases?per_page=10", "github"),
    Source("Angular Releases", "Angular", "https://api.github.com/repos/angular/angular/releases?per_page=10", "github"),
    Source("React Releases", "React", "https://api.github.com/repos/facebook/react/releases?per_page=10", "github"),
    Source("Kubernetes Releases", "DevOps", "https://api.github.com/repos/kubernetes/kubernetes/releases?per_page=10", "github"),
)


class _TextExtractor(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.parts: list[str] = []

    def handle_data(self, data: str) -> None:
        self.parts.append(data)


def _plain_text(value: Any) -> str:
    extractor = _TextExtractor()
    extractor.feed(html.unescape(str(value or "")))
    return re.sub(r"\s+", " ", " ".join(extractor.parts)).strip()


def _utc_datetime(value: Any) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError("publishedAt must be a non-empty date string")
    text = value.strip()
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        try:
            parsed = email.utils.parsedate_to_datetime(text)
        except (TypeError, ValueError, OverflowError) as exc:
            raise ValueError("publishedAt is not a valid date") from exc
    if parsed is None:
        raise ValueError("publishedAt is not a valid date")
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def canonical_url(value: Any) -> str:
    if not isinstance(value, str) or not value.strip() or value != value.strip():
        raise ValueError("sourceUrl must be a valid absolute URL")
    try:
        parsed = urllib.parse.urlsplit(value)
        if parsed.scheme.lower() not in ("http", "https") or not parsed.hostname:
            raise ValueError("sourceUrl must use HTTP or HTTPS")
        if parsed.username is not None or parsed.password is not None:
            raise ValueError("sourceUrl cannot contain credentials")
        port = parsed.port
    except (ValueError, UnicodeError) as exc:
        raise ValueError("sourceUrl must be a valid absolute URL") from exc

    try:
        host = parsed.hostname.encode("idna").decode("ascii").lower()
    except UnicodeError as exc:
        raise ValueError("sourceUrl must contain a valid hostname") from exc
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    netloc = host
    if port and not ((parsed.scheme.lower() == "http" and port == 80) or (parsed.scheme.lower() == "https" and port == 443)):
        netloc = f"{netloc}:{port}"

    query = []
    for key, val in urllib.parse.parse_qsl(parsed.query, keep_blank_values=True):
        lowered = key.lower()
        if lowered.startswith("utm_") or lowered in TRACKING_PARAMETERS:
            continue
        query.append((key, val))
    query.sort()
    path = parsed.path or "/"
    return urllib.parse.urlunsplit(
        (parsed.scheme.lower(), netloc, path, urllib.parse.urlencode(query, doseq=True), "")
    )


def validate_article(record: dict[str, Any]) -> dict[str, str]:
    if not isinstance(record, dict):
        raise ValueError("article must be an object")

    required = ("title", "summary", "category", "source", "sourceUrl", "publishedAt", "fetchedAt")
    if any(not isinstance(record.get(key), str) or not record[key].strip() for key in required):
        raise ValueError("article is incomplete")

    source_url = canonical_url(record["sourceUrl"])
    published_at = _utc_datetime(record["publishedAt"])
    fetched_at = _utc_datetime(record["fetchedAt"])
    title = re.sub(r"\s+", " ", record["title"]).strip()
    summary = re.sub(r"\s+", " ", record["summary"]).strip()
    category = record["category"].strip()
    source = record["source"].strip()
    if not title or not summary or not category or not source:
        raise ValueError("article is incomplete")

    return {
        "id": hashlib.sha256(source_url.encode("utf-8")).hexdigest()[:20],
        "title": title[:300],
        "summary": summary[:1000],
        "category": category,
        "source": source,
        "sourceUrl": source_url,
        "publishedAt": published_at,
        "fetchedAt": fetched_at,
    }


def _tag_text(element: ET.Element, *names: str) -> str:
    wanted = {name.lower() for name in names}
    for child in element.iter():
        if child.tag.rsplit("}", 1)[-1].lower() in wanted:
            text = "".join(child.itertext()).strip()
            if text:
                return text
    return ""


def _entry_link(element: ET.Element) -> str:
    for child in element:
        if child.tag.rsplit("}", 1)[-1].lower() == "link":
            href = child.attrib.get("href")
            if href and child.attrib.get("rel", "alternate") in ("alternate", ""):
                return href.strip()
            if child.text and child.text.strip():
                return child.text.strip()
    return ""


def parse_feed(payload: bytes, source: Source, fetched_at: str) -> list[dict[str, str]]:
    root = ET.fromstring(payload)
    entries = [
        element for element in root.iter()
        if element.tag.rsplit("}", 1)[-1].lower() in ("item", "entry")
    ]
    parsed: list[dict[str, str]] = []
    for entry in entries:
        raw = {
            "title": _plain_text(_tag_text(entry, "title")),
            "summary": _plain_text(_tag_text(entry, "description", "summary", "content", "encoded")),
            "category": source.category,
            "source": source.name,
            "sourceUrl": _entry_link(entry),
            "publishedAt": _tag_text(entry, "published", "pubdate", "date", "updated"),
            "fetchedAt": fetched_at,
        }
        try:
            article = validate_article(raw)
        except ValueError:
            continue
        parsed.append(article)
    return parsed


def parse_github_releases(payload: bytes, source: Source, fetched_at: str) -> list[dict[str, str]]:
    releases = json.loads(payload)
    if not isinstance(releases, list):
        raise ValueError("release API response must be a list")
    parsed: list[dict[str, str]] = []
    for release in releases:
        if not isinstance(release, dict) or release.get("draft") or release.get("prerelease"):
            continue
        raw = {
            "title": release.get("name") or release.get("tag_name"),
            "summary": _plain_text(release.get("body")) or "Official project release.",
            "category": source.category,
            "source": source.name,
            "sourceUrl": release.get("html_url"),
            "publishedAt": release.get("published_at"),
            "fetchedAt": fetched_at,
        }
        try:
            parsed.append(validate_article(raw))
        except ValueError:
            continue
    return parsed


def parse_github_advisories(payload: bytes, source: Source, fetched_at: str) -> list[dict[str, str]]:
    advisories = json.loads(payload)
    if not isinstance(advisories, list):
        raise ValueError("security advisory API response must be a list")
    parsed: list[dict[str, str]] = []
    for advisory in advisories:
        if not isinstance(advisory, dict) or advisory.get("withdrawn_at"):
            continue
        raw = {
            "title": advisory.get("summary") or advisory.get("ghsa_id"),
            "summary": _plain_text(advisory.get("description")) or advisory.get("summary"),
            "category": source.category,
            "source": source.name,
            "sourceUrl": advisory.get("html_url"),
            "publishedAt": advisory.get("published_at"),
            "fetchedAt": fetched_at,
        }
        try:
            parsed.append(validate_article(raw))
        except ValueError:
            continue
    return parsed


def parse_cisa_kev(payload: bytes, source: Source, fetched_at: str) -> list[dict[str, str]]:
    catalog = json.loads(payload)
    vulnerabilities = catalog.get("vulnerabilities") if isinstance(catalog, dict) else None
    if not isinstance(vulnerabilities, list):
        raise ValueError("CISA KEV response must contain a vulnerabilities array")
    parsed: list[dict[str, str]] = []
    for vulnerability in vulnerabilities:
        if not isinstance(vulnerability, dict):
            continue
        cve_id = vulnerability.get("cveID")
        try:
            published_at = datetime.fromisoformat(vulnerability.get("dateAdded", "")).replace(
                tzinfo=timezone.utc
            ).isoformat(timespec="seconds").replace("+00:00", "Z")
        except (TypeError, ValueError):
            continue
        name = vulnerability.get("vulnerabilityName") or cve_id
        description = vulnerability.get("shortDescription")
        if not isinstance(cve_id, str) or not re.fullmatch(r"CVE-\d{4}-\d+", cve_id):
            continue
        raw = {
            "title": f"{cve_id}: {name}",
            "summary": description,
            "category": source.category,
            "source": source.name,
            "sourceUrl": f"https://nvd.nist.gov/vuln/detail/{cve_id}",
            "publishedAt": published_at,
            "fetchedAt": fetched_at,
        }
        try:
            parsed.append(validate_article(raw))
        except ValueError:
            continue
    return parsed


def fetch_source(source: Source, fetched_at: str) -> list[dict[str, str]]:
    request = urllib.request.Request(
        source.url,
        headers={
            "Accept": "application/atom+xml, application/rss+xml, application/xml, application/json",
            "User-Agent": USER_AGENT,
        },
    )
    with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
        payload = response.read(4_000_000)
    if source.kind == "github":
        return parse_github_releases(payload, source, fetched_at)
    if source.kind == "github-advisories":
        return parse_github_advisories(payload, source, fetched_at)
    if source.kind == "cisa-kev":
        return parse_cisa_kev(payload, source, fetched_at)
    return parse_feed(payload, source, fetched_at)


def _load_existing(path: Path) -> tuple[str | None, list[dict[str, str]]]:
    if not path.exists():
        return None, []
    with path.open(encoding="utf-8") as file:
        current = json.load(file)
    if not isinstance(current, dict) or not isinstance(current.get("articles"), list):
        raise ValueError("existing news.json must contain an articles array")
    timestamp = current.get("fetchedAt")
    if timestamp is not None:
        timestamp = _utc_datetime(timestamp)

    articles = []
    for item in current["articles"]:
        try:
            articles.append(validate_article(item))
        except ValueError:
            continue
    return timestamp, articles


def update_news(
    path: Path = NEWS_PATH,
    fetcher: Callable[[Source, str], list[dict[str, str]]] = fetch_source,
    now: datetime | None = None,
) -> int:
    timestamp = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    fetched_at = timestamp.isoformat(timespec="seconds").replace("+00:00", "Z")
    old_timestamp, existing = _load_existing(path)

    successes = 0
    collected: list[dict[str, str]] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as executor:
        futures = {executor.submit(fetcher, source, fetched_at): source for source in SOURCES}
        for future in concurrent.futures.as_completed(futures):
            try:
                collected.extend(future.result())
                successes += 1
            except Exception as exc:
                print(f"Source failed ({futures[future].name}): {exc}")

    if successes == 0:
        raise RuntimeError("All news sources failed; existing news.json was not changed")

    by_url: dict[str, dict[str, str]] = {}
    for article in existing + collected:
        try:
            valid = validate_article(article)
        except ValueError:
            continue
        by_url.setdefault(valid["sourceUrl"], valid)
    sorted_articles = sorted(
        by_url.values(),
        key=lambda item: (item["publishedAt"], item["sourceUrl"]),
        reverse=True,
    )
    articles = []
    category_counts: dict[str, int] = {}
    for article in sorted_articles:
        count = category_counts.get(article["category"], 0)
        if count >= MAX_PER_CATEGORY:
            continue
        articles.append(article)
        category_counts[article["category"]] = count + 1
        if len(articles) == MAX_ARTICLES:
            break

    document = {
        "fetchedAt": fetched_at if successes else old_timestamp,
        "articles": articles,
    }
    rendered = json.dumps(document, ensure_ascii=False, indent=2) + "\n"
    path.parent.mkdir(parents=True, exist_ok=True)
    previous = path.read_text(encoding="utf-8") if path.exists() else ""
    if rendered != previous:
        temporary_path: str | None = None
        try:
            with tempfile.NamedTemporaryFile(
                "w", encoding="utf-8", dir=path.parent, delete=False
            ) as file:
                temporary_path = file.name
                file.write(rendered)
            os.replace(temporary_path, path)
        finally:
            if temporary_path and os.path.exists(temporary_path):
                os.unlink(temporary_path)
    print(f"Updated {len(articles)} articles from {successes}/{len(SOURCES)} successful sources")
    return successes


if __name__ == "__main__":
    update_news()
