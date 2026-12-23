#!/usr/bin/env python3
"""Fetch, validate, and persist the TechBite dynamic news feed."""

from __future__ import annotations

import concurrent.futures
import email.utils
import hashlib
import html
import ipaddress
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
CUSTOM_SOURCE_HOSTS = {
    "api.github.com",
    # Add an exact HTTPS hostname here only after reviewing a source in the repository.
}
TRACKING_PARAMETERS = {
    "fbclid",
    "gclid",
    "mc_cid",
    "mc_eid",
    "ref_src",
    "ref_url",
}
APPROVED_SOURCE_TYPES = {
    "Official product website",
    "Official announcements",
    "Official documentation",
    "RSS/Atom feed",
    "GitHub releases",
    "GitHub repository",
    "Other official source",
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
        if parsed.scheme.lower() != "https" or not parsed.hostname:
            raise ValueError("sourceUrl must use HTTPS")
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
    if port and port != 443:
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


def _is_public_hostname(host: str) -> bool:
    if not host or "." not in host or host.endswith(
        (".localhost", ".local", ".internal", ".test", ".example", ".invalid")
    ):
        return False
    try:
        ipaddress.ip_address(host)
    except ValueError:
        return True
    return False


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


class _SameHostHTTPSRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request: urllib.request.Request, response: Any, code: int, message: str, headers: Any, new_url: str):
        old = urllib.parse.urlsplit(request.full_url)
        new = urllib.parse.urlsplit(new_url)
        if (
            new.scheme != "https"
            or new.hostname != old.hostname
            or new.username is not None
            or new.password is not None
            or new.port is not None
        ):
            raise urllib.error.HTTPError(new_url, code, "Cross-host or insecure redirect rejected", headers, None)
        return super().redirect_request(request, response, code, message, headers, new_url)


def fetch_source(source: Source, fetched_at: str) -> list[dict[str, str]]:
    request = urllib.request.Request(
        source.url,
        headers={
            "Accept": "application/atom+xml, application/rss+xml, application/xml, application/json",
            "User-Agent": USER_AGENT,
        },
    )
    opener = urllib.request.build_opener(_SameHostHTTPSRedirect())
    with opener.open(request, timeout=TIMEOUT_SECONDS) as response:
        payload = response.read(4_000_000)
    if source.kind == "github":
        return parse_github_releases(payload, source, fetched_at)
    if source.kind == "github-advisories":
        return parse_github_advisories(payload, source, fetched_at)
    if source.kind == "cisa-kev":
        return parse_cisa_kev(payload, source, fetched_at)
    return parse_feed(payload, source, fetched_at)


def load_approved_sources(path: Path = ROOT / "data" / "approved-technologies.json") -> list[Source]:
    with path.open(encoding="utf-8") as file:
        config = json.load(file)
    if not isinstance(config, dict) or config.get("schemaVersion") != 1:
        raise ValueError("approved technology configuration has an unsupported schema")
    technologies = config.get("technologies")
    if not isinstance(technologies, list) or len(technologies) > 50:
        raise ValueError("approved technology configuration has an invalid technologies list")

    approved_sources: list[Source] = []
    seen_urls: set[str] = set()
    seen_technologies: set[str] = set()
    for technology in technologies:
        if not isinstance(technology, dict):
            raise ValueError("technology configuration entries must be objects")
        name = technology.get("name")
        category = technology.get("category")
        sources = technology.get("sources")
        if not isinstance(name, str) or not name.strip() or len(name) > 80:
            raise ValueError("technology configuration includes an invalid name")
        normalized_name = re.sub(r"\s+", " ", name).strip().casefold()
        if normalized_name in seen_technologies:
            raise ValueError(f"{name}: duplicate technology")
        seen_technologies.add(normalized_name)
        if not isinstance(category, str) or not category.strip() or len(category) > 60:
            raise ValueError(f"{name}: category must be a non-empty string")
        try:
            _utc_datetime(technology.get("approvedAt"))
        except ValueError as exc:
            raise ValueError(f"{name}: approval timestamp is missing or invalid") from exc
        if not isinstance(sources, list) or not 1 <= len(sources) <= 20:
            raise ValueError(f"{name}: sources must be a list of 1–20 entries")

        technology_urls: set[str] = set()
        for source in sources:
            if not isinstance(source, dict):
                raise ValueError(f"{name}: source entries must be objects")
            source_type = source.get("type")
            if source_type not in APPROVED_SOURCE_TYPES:
                raise ValueError(f"{name}: unsupported approved source type {source_type!r}")
            url = canonical_url(source.get("url"))
            parsed_url = urllib.parse.urlsplit(url)
            host = parsed_url.hostname or ""
            if not _is_public_hostname(host):
                raise ValueError(f"{name}: source must use a public DNS hostname")
            if url in technology_urls:
                raise ValueError(f"{name}: duplicate source URL")
            technology_urls.add(url)
            try:
                _utc_datetime(source.get("approvedAt"))
            except ValueError as exc:
                raise ValueError(f"{name}: source approval timestamp is missing or invalid") from exc
            if source_type not in ("RSS/Atom feed", "GitHub releases"):
                print(f"Skipping non-feed source for scheduled collection: {name} ({source_type})")
                continue
            parsed = parsed_url
            if parsed.scheme != "https" or parsed.port or host not in CUSTOM_SOURCE_HOSTS:
                raise ValueError(f"{name}: source host {host!r} is not repository-approved")
            if host.endswith((".localhost", ".local", ".internal")):
                raise ValueError(f"{name}: local source hosts are not allowed")
            if source_type == "GitHub releases":
                if host != "api.github.com" or not re.fullmatch(
                    r"/repos/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/releases", parsed.path
                ):
                    raise ValueError(f"{name}: GitHub releases must use the official releases API")
                kind = "github"
            else:
                kind = "rss"
            if url in seen_urls:
                continue
            seen_urls.add(url)
            approved_sources.append(Source(
                name=f"{name.strip()} — {source_type}",
                category=category.strip(),
                url=url,
                kind=kind,
            ))
    return approved_sources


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
    sources = SOURCES + tuple(load_approved_sources())
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as executor:
        futures = {executor.submit(fetcher, source, fetched_at): source for source in sources}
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
    print(f"Updated {len(articles)} articles from {successes}/{len(sources)} successful sources")
    return successes


if __name__ == "__main__":
    update_news()
