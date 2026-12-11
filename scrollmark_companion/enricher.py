"""Zero-AI bare-link metadata enricher for Scrollmark Companion.

Fetches `<title>`, `og:title`, `og:description`, and `<meta name="description">`
for bookmarked tweets that contain external links (`github.com`, `arxiv.org`,
blogs, etc.) without a Twitter preview card, then updates `card_text` and the
SQLite FTS5 index incrementally.

Security:
- Strictly allows public `http://` and `https://` destinations only.
- Rejects loopback, RFC1918 private, link-local, multicast, and reserved IP ranges
  before issuing any network request (SSRF protection).
- Caps response reads to 128 KB and enforces a 5-second timeout.
"""
from __future__ import annotations

import ipaddress
import json
import re
import socket
import urllib.request
from html.parser import HTMLParser
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import urlsplit

_SKIP_DOMAINS = frozenset({"t.co", "x.com", "twitter.com", "mobile.twitter.com", "mobile.x.com"})
_MAX_HTML_BYTES = 128 * 1024
_DEFAULT_TIMEOUT_SECS = 5.0
_WHITESPACE_RE = re.compile(r"\s+")


class _MetaExtractor(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._in_title = False
        self._title_parts: List[str] = []
        self.og_title = ""
        self.og_desc = ""
        self.meta_desc = ""

    def handle_starttag(self, tag: str, attrs: List[Tuple[str, Optional[str]]]) -> None:
        low = tag.lower()
        if low == "title":
            self._in_title = True
            return
        if low != "meta":
            return
        attr_map = {k.lower(): (v or "").strip() for k, v in attrs if k}
        content = attr_map.get("content", "")
        if not content:
            return
        prop = attr_map.get("property", "").lower()
        name = attr_map.get("name", "").lower()
        if prop in ("og:title", "twitter:title") and not self.og_title:
            self.og_title = content
        elif prop in ("og:description", "twitter:description") and not self.og_desc:
            self.og_desc = content
        elif name == "description" and not self.meta_desc:
            self.meta_desc = content

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() == "title":
            self._in_title = False

    def handle_data(self, data: str) -> None:
        if self._in_title:
            self._title_parts.append(data)

    def summary(self) -> str:
        title = _WHITESPACE_RE.sub(" ", self.og_title or "".join(self._title_parts)).strip()
        desc = _WHITESPACE_RE.sub(" ", self.og_desc or self.meta_desc).strip()
        if title and desc:
            if desc.lower().startswith(title.lower()):
                return desc[:600]
            return f"{title} — {desc}"[:600]
        return (title or desc)[:600]


def is_safe_public_url(url: str) -> bool:
    try:
        parsed = urlsplit(url)
    except ValueError:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    host = (parsed.hostname or "").strip().lower()
    if not host or host in ("localhost",) or host in _SKIP_DOMAINS:
        return False
    if host.endswith(".twimg.com") or host.endswith(".twitter.com") or host.endswith(".local"):
        return False
    try:
        infos = socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)
    except OSError:
        return False
    if not infos:
        return False
    for info in infos:
        addr = info[4][0]
        try:
            ip = ipaddress.ip_address(addr)
        except ValueError:
            return False
        if (
            ip.is_private
            or ip.is_loopback
            or ip.is_link_local
            or ip.is_multicast
            or ip.is_reserved
            or ip.is_unspecified
        ):
            return False
    return True


def parse_html_metadata(html_text: str) -> str:
    parser = _MetaExtractor()
    try:
        parser.feed(html_text)
        parser.close()
    except Exception:
        pass
    return parser.summary()


def fetch_url_metadata(url: str, *, timeout: float = _DEFAULT_TIMEOUT_SECS) -> str:
    if not is_safe_public_url(url):
        return ""
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "ScrollmarkCompanion/1.0 (+local-metadata-enricher)",
            "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            ctype = (resp.headers.get("Content-Type") or "").lower()
            if ctype and "html" not in ctype and "xml" not in ctype and "text/plain" not in ctype:
                return ""
            raw = resp.read(_MAX_HTML_BYTES)
    except Exception:
        return ""
    text = raw.decode("utf-8", errors="ignore")
    return parse_html_metadata(text)


def extract_external_urls_from_raw_json(raw_json: str) -> List[str]:
    if not raw_json:
        return []
    try:
        obj = json.loads(raw_json)
    except ValueError:
        return []
    if not isinstance(obj, dict):
        return []
    legacy = obj.get("legacy") if isinstance(obj.get("legacy"), dict) else {}
    entities = legacy.get("entities") if isinstance(legacy.get("entities"), dict) else {}
    urls = entities.get("urls") if isinstance(entities.get("urls"), list) else []
    out: List[str] = []
    seen = set()
    for item in urls:
        if not isinstance(item, dict):
            continue
        expanded = str(item.get("expanded_url") or item.get("url") or "").strip()
        if not expanded or expanded in seen:
            continue
        try:
            host = (urlsplit(expanded).hostname or "").lower()
        except ValueError:
            continue
        if not host or host in _SKIP_DOMAINS or host.endswith(".twimg.com") or host.endswith(".twitter.com"):
            continue
        seen.add(expanded)
        out.append(expanded)
    return out


def enrich_bare_links(
    store: Any,
    *,
    max_tweets: int = 50,
    bookmarked_only: bool = True,
    fetcher: Optional[Callable[[str], str]] = None,
) -> Dict[str, Any]:
    """Enrich tweets missing `card_text` by extracting `<title>` and meta descriptions
    for their external URLs and updating SQLite FTS5 incrementally."""
    fetch_fn = fetcher or fetch_url_metadata
    candidates = store.list_tweets_missing_card_text(
        limit=max(1, min(500, int(max_tweets or 50))),
        bookmarked_only=bookmarked_only,
    )
    inspected = 0
    fetched_urls = 0
    updated = 0

    for tweet_id, raw_json in candidates:
        inspected += 1
        ext_urls = extract_external_urls_from_raw_json(raw_json)
        if not ext_urls:
            continue
        snippets: List[str] = []
        for url in ext_urls[:2]:
            fetched_urls += 1
            meta = (fetch_fn(url) or "").strip()
            if meta and meta not in snippets:
                snippets.append(meta)
        if snippets and store.update_tweet_card_text(tweet_id, " | ".join(snippets)):
            updated += 1

    return {
        "ok": True,
        "inspected_tweets": inspected,
        "fetched_urls": fetched_urls,
        "updated_tweets": updated,
    }


__all__ = [
    "is_safe_public_url",
    "parse_html_metadata",
    "fetch_url_metadata",
    "extract_external_urls_from_raw_json",
    "enrich_bare_links",
]
