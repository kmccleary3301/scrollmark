#!/usr/bin/env python3
"""Fast local agent search CLI + stdio MCP server over the Scrollmark SQLite cache.

Zero third-party dependencies (Python 3 stdlib only). Works both as:
  1. Single-call CLI for Claude Code / Codex / omp / Antigravity / shell scripts:
       scrollmark-search "is:bookmarked @roon scaling"
       scrollmark-search bookmarks "cuda kernel" --limit 15
       scrollmark-search thread 1998765432109876543
       scrollmark-search folders
       scrollmark-search authors roon
       scrollmark-search sync ~/Downloads/twitter-web-exporter-*.json
  2. Zero-dependency stdio MCP server:
       scrollmark-search mcp
"""
from __future__ import annotations

import argparse
import datetime as _dt
import glob
import json
import math
import os
import re
import sqlite3
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, Iterable, List, Mapping, Optional, Sequence, Set, Tuple
from urllib.parse import urlparse

DEFAULT_DB_PATH = Path.home() / ".scrollmark" / "local_ingest.sqlite"
TWITTER_SNOWFLAKE_EPOCH_MS = 1288834974657

_TOKEN_RE = re.compile(r'(-?"[^"]+"|\S+)')
_FTS_WORD_RE = re.compile(r"[0-9A-Za-z_]+")
_RELATIVE_DATE_RE = re.compile(r"^(\d+)([hdwmy])$", re.IGNORECASE)
_TWEET_ID_RE = re.compile(r"(?:status(?:es)?/|^\s*)(\d{10,22})\b")

_SYNONYM_MAP: Dict[str, Tuple[str, ...]] = {
    "llm": ("language model", "transformer"),
    "vllm": ("kv cache", "pagedattention"),
    "cuda": ("gpu", "kernel", "triton"),
    "triton": ("cuda", "gpu", "kernel"),
    "k8s": ("kubernetes",),
    "kubernetes": ("k8s",),
    "postgres": ("postgresql", "psql"),
    "postgresql": ("postgres",),
    "ts": ("typescript",),
    "typescript": ("ts",),
    "js": ("javascript",),
    "javascript": ("js",),
    "py": ("python",),
    "ml": ("machine learning",),
    "rl": ("reinforcement learning", "grpo", "ppo"),
    "rlhf": ("dpo", "grpo", "alignment"),
    "rag": ("retrieval", "embeddings"),
    "mcp": ("model context protocol",),
    "cli": ("terminal", "command line"),
    "tui": ("terminal",),
    "sqlite": ("fts5", "sql"),
    "wasm": ("webassembly",),
}


def _as_str(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    return str(value)


def _as_int(value: Any, default: int = 0) -> int:
    try:
        if value is None or isinstance(value, bool):
            return default
        return int(value)
    except (TypeError, ValueError):
        return default


def _as_dict(value: Any) -> Dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _now_ms() -> int:
    return int(time.time() * 1000)


def _decode_snowflake_ms(raw_id: Any) -> int:
    text = _as_str(raw_id).strip()
    if not text.isdigit():
        return 0
    try:
        val = int(text)
    except ValueError:
        return 0
    if val <= 0:
        return 0
    ms = (val >> 22) + TWITTER_SNOWFLAKE_EPOCH_MS
    if 1_262_304_000_000 <= ms <= 4_102_444_800_000:
        return ms
    return 0


def _parse_twitter_created_at_ms(raw_created_at: Any, fallback_id: Any = "") -> int:
    text = _as_str(raw_created_at).strip()
    if text:
        for fmt in ("%a %b %d %H:%M:%S %z %Y", "%Y-%m-%dT%H:%M:%S.%fZ", "%Y-%m-%dT%H:%M:%SZ"):
            try:
                dt = _dt.datetime.strptime(text, fmt)
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=_dt.timezone.utc)
                return int(dt.timestamp() * 1000)
            except ValueError:
                continue
    return _decode_snowflake_ms(fallback_id)


def _format_iso_date(ms: int) -> str:
    if ms <= 0:
        return ""
    try:
        return _dt.datetime.fromtimestamp(ms / 1000.0, tz=_dt.timezone.utc).strftime("%Y-%m-%d")
    except (OverflowError, OSError, ValueError):
        return ""


def _parse_date_bound_ms(raw: str, *, is_until: bool = False, now_ms: Optional[int] = None) -> Optional[int]:
    val = (raw or "").strip().strip('"').strip("'").lower()
    if not val:
        return None
    now = now_ms if now_ms is not None else _now_ms()
    now_dt = _dt.datetime.fromtimestamp(now / 1000.0, tz=_dt.timezone.utc)
    today_start = _dt.datetime(now_dt.year, now_dt.month, now_dt.day, tzinfo=_dt.timezone.utc)

    if val == "today":
        dt = today_start + (_dt.timedelta(days=1) if is_until else _dt.timedelta(0))
        return int(dt.timestamp() * 1000)
    if val == "yesterday":
        dt = today_start - _dt.timedelta(days=1) + (_dt.timedelta(days=1) if is_until else _dt.timedelta(0))
        return int(dt.timestamp() * 1000)

    rel = _RELATIVE_DATE_RE.match(val)
    if rel:
        amount = int(rel.group(1))
        unit = rel.group(2).lower()
        mult_ms = {
            "h": 3_600_000,
            "d": 86_400_000,
            "w": 7 * 86_400_000,
            "m": 30 * 86_400_000,
            "y": 365 * 86_400_000,
        }[unit]
        return max(0, now - amount * mult_ms)

    # Full YYYY-MM-DD
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", val):
        try:
            dt = _dt.datetime.strptime(val, "%Y-%m-%d").replace(tzinfo=_dt.timezone.utc)
            if is_until:
                dt += _dt.timedelta(days=1)
            return int(dt.timestamp() * 1000)
        except ValueError:
            return None

    # Partial YYYY-MM
    if re.fullmatch(r"\d{4}-\d{2}", val):
        try:
            year, month = int(val[:4]), int(val[5:7])
            if is_until:
                if month == 12:
                    dt = _dt.datetime(year + 1, 1, 1, tzinfo=_dt.timezone.utc)
                else:
                    dt = _dt.datetime(year, month + 1, 1, tzinfo=_dt.timezone.utc)
            else:
                dt = _dt.datetime(year, month, 1, tzinfo=_dt.timezone.utc)
            return int(dt.timestamp() * 1000)
        except ValueError:
            return None

    # Year YYYY
    if re.fullmatch(r"\d{4}", val):
        try:
            year = int(val)
            dt = _dt.datetime(year + (1 if is_until else 0), 1, 1, tzinfo=_dt.timezone.utc)
            return int(dt.timestamp() * 1000)
        except ValueError:
            return None

    return None


def _extract_tweet_id(raw: str) -> str:
    m = _TWEET_ID_RE.search(raw or "")
    return m.group(1) if m else (raw or "").strip()


def _extract_article_text(tweet: Mapping[str, Any]) -> str:
    priv = _as_dict(tweet.get("twe_private_fields"))
    md = _as_str(priv.get("article_markdown")).strip()
    if md:
        return md
    article = _as_dict(tweet.get("article"))
    res = _as_dict(_as_dict(article.get("article_results")).get("result"))
    if not res:
        return ""
    parts: List[str] = []
    title = _as_str(res.get("title")).strip()
    preview = _as_str(res.get("preview_text")).strip()
    if title:
        parts.append(title)
    if preview and preview != title:
        parts.append(preview)
    plain = _as_str(res.get("plain_text")).strip()
    if plain and plain not in parts:
        parts.append(plain)
    content_state = _as_dict(res.get("content_state"))
    blocks = content_state.get("blocks")
    if isinstance(blocks, list):
        for blk in blocks:
            txt = _as_str(_as_dict(blk).get("text")).strip()
            if txt:
                parts.append(txt)
    return "\n".join(parts)


def _extract_card_text(tweet: Mapping[str, Any]) -> str:
    card = _as_dict(tweet.get("card"))
    if not card:
        return ""
    parts: List[str] = []
    seen: Set[str] = set()

    def add(val: Any) -> None:
        s = _as_str(val).strip()
        if not s or len(s) < 2 or s.startswith("http://") or s.startswith("https://"):
            return
        low = s.lower()
        if low not in seen:
            seen.add(low)
            parts.append(s)

    legacy = _as_dict(card.get("legacy"))
    binding_values = legacy.get("binding_values") or card.get("binding_values")
    if isinstance(binding_values, list):
        for entry in binding_values:
            e = _as_dict(entry)
            key = _as_str(e.get("key")).lower()
            val_obj = _as_dict(e.get("value"))
            sval = _as_str(val_obj.get("string_value")).strip()
            if not sval:
                continue
            if key in {"title", "description", "vanity_url", "domain", "summary", "choice1_label", "choice2_label"}:
                add(sval)
            elif key == "unified_card" and sval.startswith("{"):
                try:
                    uc = json.loads(sval)
                    comp = _as_dict(uc.get("component_objects"))
                    for cobj in comp.values():
                        data = _as_dict(_as_dict(cobj).get("data"))
                        add(_as_dict(data.get("title")).get("content"))
                        add(_as_dict(data.get("subtitle")).get("content"))
                        add(_as_dict(data.get("description")).get("content"))
                except Exception:
                    pass
    return " · ".join(parts)


def _extract_alt_text(tweet: Mapping[str, Any]) -> str:
    legacy = _as_dict(tweet.get("legacy"))
    media_list = (
        _as_dict(legacy.get("extended_entities")).get("media")
        or _as_dict(legacy.get("entities")).get("media")
        or []
    )
    if not isinstance(media_list, list):
        return ""
    alts: List[str] = []
    seen: Set[str] = set()
    for item in media_list:
        alt = _as_str(_as_dict(item).get("ext_alt_text")).strip()
        if alt and alt.lower() not in seen:
            seen.add(alt.lower())
            alts.append(alt)
    return " | ".join(alts)


def _extract_urls_text(tweet: Mapping[str, Any]) -> str:
    legacy = _as_dict(tweet.get("legacy"))
    entities = _as_dict(legacy.get("entities"))
    urls = entities.get("urls")
    if not isinstance(urls, list):
        return ""
    out: List[str] = []
    seen: Set[str] = set()
    for u in urls:
        uobj = _as_dict(u)
        expanded = _as_str(uobj.get("expanded_url") or uobj.get("url")).strip()
        if expanded and expanded not in seen:
            seen.add(expanded)
            out.append(expanded)
    return " ".join(out)


def _extract_full_text(tweet: Mapping[str, Any]) -> str:
    article = _extract_article_text(tweet)
    if article:
        return article
    note = _as_dict(_as_dict(_as_dict(tweet.get("note_tweet")).get("note_tweet_results")).get("result"))
    note_text = _as_str(note.get("text")).strip()
    if note_text:
        return note_text
    legacy = _as_dict(tweet.get("legacy"))
    return _as_str(legacy.get("full_text") or legacy.get("text") or tweet.get("full_text") or "").strip()


def _extract_quoted_text(tweet: Mapping[str, Any]) -> str:
    qsr = _as_dict(tweet.get("quoted_status_result"))
    qres = _as_dict(qsr.get("result"))
    if _as_str(qres.get("__typename")) == "TweetWithVisibilityResults":
        qres = _as_dict(qres.get("tweet"))
    if not qres:
        return ""
    qcore = _as_dict(_as_dict(_as_dict(qres.get("core")).get("user_results")).get("result"))
    qu_core = _as_dict(qcore.get("core"))
    qu_leg = _as_dict(qcore.get("legacy"))
    q_handle = _as_str(qu_core.get("screen_name") or qu_leg.get("screen_name")).strip()
    q_text = _extract_full_text(qres)
    if q_handle and q_text:
        return f"@{q_handle}: {q_text}"
    return q_text


def _extract_media_urls(raw: Mapping[str, Any]) -> List[Dict[str, str]]:
    legacy = _as_dict(raw.get("legacy"))
    media_list = (
        _as_dict(legacy.get("extended_entities")).get("media")
        or _as_dict(legacy.get("entities")).get("media")
        or []
    )
    if not isinstance(media_list, list):
        return []
    out: List[Dict[str, str]] = []
    for item in media_list:
        m = _as_dict(item)
        mtype = _as_str(m.get("type") or "photo")
        url = _as_str(m.get("media_url_https") or m.get("media_url")).strip()
        alt = _as_str(m.get("ext_alt_text")).strip()
        if mtype in ("video", "animated_gif"):
            variants = _as_dict(m.get("video_info")).get("variants")
            if isinstance(variants, list):
                mp4s = [v for v in variants if _as_str(_as_dict(v).get("content_type")) == "video/mp4"]
                if mp4s:
                    mp4s.sort(key=lambda v: _as_int(_as_dict(v).get("bitrate")), reverse=True)
                    url = _as_str(_as_dict(mp4s[0]).get("url") or url).strip()
        if url:
            entry: Dict[str, str] = {"type": mtype, "url": url}
            if alt:
                entry["alt"] = alt
            out.append(entry)
    return out


def resolve_db_path(explicit: Optional[str] = None) -> Path:
    if explicit:
        return Path(explicit).expanduser().resolve()
    env = os.environ.get("SCROLLMARK_DB", "").strip()
    if env:
        return Path(env).expanduser().resolve()
    return DEFAULT_DB_PATH


def find_latest_dexie_backup() -> Optional[Path]:
    candidates: List[Path] = []
    for pattern in (
        str(Path.home() / "Downloads" / "twitter-web-exporter-*.json"),
        str(Path.home() / "Downloads" / "scrollmark-*.json"),
        str(Path.home() / ".scrollmark" / "*.json"),
    ):
        for hit in glob.glob(pattern):
            p = Path(hit)
            if p.is_file():
                candidates.append(p)
    if not candidates:
        return None
    candidates.sort(key=lambda p: p.stat().st_mtime, reverse=True)
    return candidates[0]


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS local_tweets (
            tweet_id TEXT PRIMARY KEY,
            author_id TEXT NOT NULL DEFAULT '',
            author_screen_name TEXT NOT NULL DEFAULT '',
            author_name TEXT NOT NULL DEFAULT '',
            full_text TEXT NOT NULL DEFAULT '',
            card_text TEXT NOT NULL DEFAULT '',
            alt_text TEXT NOT NULL DEFAULT '',
            ocr_text TEXT NOT NULL DEFAULT '',
            quoted_text TEXT NOT NULL DEFAULT '',
            urls_text TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL DEFAULT '',
            created_at_ms INTEGER NOT NULL DEFAULT 0,
            lang TEXT NOT NULL DEFAULT '',
            conversation_id TEXT NOT NULL DEFAULT '',
            in_reply_to_status_id TEXT NOT NULL DEFAULT '',
            bookmark_folder_id TEXT NOT NULL DEFAULT '',
            bookmark_folder_name TEXT NOT NULL DEFAULT '',
            favorite_count INTEGER NOT NULL DEFAULT 0,
            retweet_count INTEGER NOT NULL DEFAULT 0,
            reply_count INTEGER NOT NULL DEFAULT 0,
            bookmark_count INTEGER NOT NULL DEFAULT 0,
            has_media INTEGER NOT NULL DEFAULT 0,
            bookmarked INTEGER NOT NULL DEFAULT 0,
            favorited INTEGER NOT NULL DEFAULT 0,
            is_quote INTEGER NOT NULL DEFAULT 0,
            is_retweet INTEGER NOT NULL DEFAULT 0,
            bookmarked_at_ms INTEGER NOT NULL DEFAULT 0,
            liked_at_ms INTEGER NOT NULL DEFAULT 0,
            source TEXT NOT NULL DEFAULT '',
            namespace TEXT NOT NULL DEFAULT 'default',
            raw_json TEXT NOT NULL,
            first_seen_ms INTEGER NOT NULL,
            last_seen_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_local_tweets_author
            ON local_tweets(author_screen_name);
        CREATE INDEX IF NOT EXISTS idx_local_tweets_author_lower
            ON local_tweets(LOWER(author_screen_name));
        CREATE INDEX IF NOT EXISTS idx_local_tweets_author_name_lower
            ON local_tweets(LOWER(author_name));
        CREATE INDEX IF NOT EXISTS idx_local_tweets_folder
            ON local_tweets(bookmark_folder_id);
        CREATE INDEX IF NOT EXISTS idx_local_tweets_created
            ON local_tweets(created_at_ms DESC);
        CREATE INDEX IF NOT EXISTS idx_local_tweets_seen
            ON local_tweets(last_seen_ms DESC);
        CREATE INDEX IF NOT EXISTS idx_local_tweets_conversation
            ON local_tweets(conversation_id);
        CREATE INDEX IF NOT EXISTS idx_local_tweets_bookmarked
            ON local_tweets(bookmarked);

        CREATE VIRTUAL TABLE IF NOT EXISTS local_tweets_fts USING fts5(
            tweet_id UNINDEXED,
            body_text,
            card_text,
            alt_text,
            ocr_text,
            author_screen_name,
            author_name,
            folder_name,
            quoted_text,
            tokenize = 'porter unicode61 remove_diacritics 2'
        );

        CREATE TABLE IF NOT EXISTS local_users (
            user_id TEXT PRIMARY KEY,
            screen_name TEXT NOT NULL DEFAULT '',
            name TEXT NOT NULL DEFAULT '',
            description TEXT NOT NULL DEFAULT '',
            followers_count INTEGER NOT NULL DEFAULT 0,
            following_count INTEGER NOT NULL DEFAULT 0,
            verified INTEGER NOT NULL DEFAULT 0,
            blue_verified INTEGER NOT NULL DEFAULT 0,
            source TEXT NOT NULL DEFAULT '',
            namespace TEXT NOT NULL DEFAULT 'default',
            raw_json TEXT NOT NULL,
            first_seen_ms INTEGER NOT NULL,
            last_seen_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_local_users_screen_name
            ON local_users(screen_name);
        """
    )
    existing_cols = {
        str(r[1]) for r in conn.execute("PRAGMA table_info(local_tweets)").fetchall()
    }
    migrations = [
        ("card_text", "TEXT NOT NULL DEFAULT ''"),
        ("alt_text", "TEXT NOT NULL DEFAULT ''"),
        ("ocr_text", "TEXT NOT NULL DEFAULT ''"),
        ("quoted_text", "TEXT NOT NULL DEFAULT ''"),
        ("urls_text", "TEXT NOT NULL DEFAULT ''"),
        ("bookmarked", "INTEGER NOT NULL DEFAULT 0"),
        ("favorited", "INTEGER NOT NULL DEFAULT 0"),
        ("is_quote", "INTEGER NOT NULL DEFAULT 0"),
        ("is_retweet", "INTEGER NOT NULL DEFAULT 0"),
        ("bookmarked_at_ms", "INTEGER NOT NULL DEFAULT 0"),
        ("liked_at_ms", "INTEGER NOT NULL DEFAULT 0"),
    ]
    for col, col_def in migrations:
        if col not in existing_cols:
            conn.execute(f"ALTER TABLE local_tweets ADD COLUMN {col} {col_def}")


def open_db(db_path: Path, *, read_only: bool = False) -> sqlite3.Connection:
    if read_only:
        if not db_path.exists():
            raise FileNotFoundError(
                f"Scrollmark SQLite cache not found at {db_path}. "
                f"Run `scrollmark-search sync` to import your latest Scrollmark JSON export, "
                f"or enable localhost companion sync in Scrollmark settings."
            )
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=5.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA query_only = ON")
        conn.execute("PRAGMA cache_size = -32000")
        return conn

    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=15.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 10000")
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA synchronous = NORMAL")
    conn.execute("PRAGMA temp_store = MEMORY")
    conn.execute("PRAGMA cache_size = -64000")
    ensure_schema(conn)
    return conn


@dataclass
class ParsedQuery:
    raw: str
    clauses: List[List[str]] = field(default_factory=list)  # OR of AND FTS expressions
    positive_terms: List[str] = field(default_factory=list)
    negated_terms: List[str] = field(default_factory=list)
    authors_in: List[str] = field(default_factory=list)
    authors_out: List[str] = field(default_factory=list)
    folders_in: List[str] = field(default_factory=list)
    folders_out: List[str] = field(default_factory=list)
    domains_in: List[str] = field(default_factory=list)
    domains_out: List[str] = field(default_factory=list)
    urls_in: List[str] = field(default_factory=list)
    flags_in: Set[str] = field(default_factory=set)
    flags_out: Set[str] = field(default_factory=set)
    langs_in: List[str] = field(default_factory=list)
    conversation_id: str = ""
    since_ms: Optional[int] = None
    until_ms: Optional[int] = None
    min_likes: Optional[int] = None
    min_bookmarks: Optional[int] = None
    min_retweets: Optional[int] = None
    min_replies: Optional[int] = None


def parse_search_query(raw_query: str, *, now_ms: Optional[int] = None) -> ParsedQuery:
    parsed = ParsedQuery(raw=(raw_query or "").strip())
    if not parsed.raw:
        return parsed

    tokens = _TOKEN_RE.findall(parsed.raw)
    current_clause: List[str] = []
    negate_next = False

    def flush_clause() -> None:
        nonlocal current_clause
        if current_clause:
            parsed.clauses.append(current_clause)
            current_clause = []

    for tok in tokens:
        up = tok.upper()
        if up == "AND":
            continue
        if up == "OR":
            flush_clause()
            continue
        if up == "NOT":
            negate_next = True
            continue

        negated = negate_next
        negate_next = False
        body = tok
        if body.startswith("-") and len(body) > 1:
            negated = True
            body = body[1:]

        # Quoted phrase
        if body.startswith('"') and body.endswith('"') and len(body) >= 2:
            phrase = body[1:-1].strip()
            words = _FTS_WORD_RE.findall(phrase)
            if words:
                expr = '"' + " ".join(w.lower() for w in words) + '"'
                if negated:
                    parsed.negated_terms.append(phrase.lower())
                else:
                    current_clause.append(expr)
                    parsed.positive_terms.extend(w.lower() for w in words)
            continue

        # Shorthand @author
        if body.startswith("@") and len(body) > 1:
            val = body[1:].strip().strip('"').lower()
            if val:
                if negated:
                    parsed.authors_out.append(val)
                else:
                    parsed.authors_in.append(val)
            continue

        # key:value operator
        if ":" in body and not body.startswith(":"):
            key, val = body.split(":", 1)
            key = key.strip().lower()
            val_clean = val.strip().strip('"').strip("'")
            val_low = val_clean.lower()
            if key in ("from", "author", "user") and val_low:
                target = val_low.lstrip("@")
                (parsed.authors_out if negated else parsed.authors_in).append(target)
                continue
            if key in ("folder", "bookmark_folder") and val_clean:
                (parsed.folders_out if negated else parsed.folders_in).append(val_clean)
                continue
            if key in ("is", "has", "filter") and val_low:
                (parsed.flags_out if negated else parsed.flags_in).add(val_low)
                continue
            if key == "domain" and val_low:
                host = val_low.removeprefix("https://").removeprefix("http://").removeprefix("www.").split("/")[0]
                if host:
                    (parsed.domains_out if negated else parsed.domains_in).append(host)
                continue
            if key == "url" and val_low:
                parsed.urls_in.append(val_low)
                continue
            if key == "lang" and val_low:
                parsed.langs_in.append(val_low)
                continue
            if key == "conversation_id" and val_clean:
                parsed.conversation_id = _extract_tweet_id(val_clean)
                continue
            if key == "since" and val_clean:
                ms = _parse_date_bound_ms(val_clean, is_until=False, now_ms=now_ms)
                if ms is not None:
                    parsed.since_ms = ms
                continue
            if key == "until" and val_clean:
                ms = _parse_date_bound_ms(val_clean, is_until=True, now_ms=now_ms)
                if ms is not None:
                    parsed.until_ms = ms
                continue
            if key in ("min_likes", "min_faves") and val_clean.isdigit():
                parsed.min_likes = int(val_clean)
                continue
            if key == "min_bookmarks" and val_clean.isdigit():
                parsed.min_bookmarks = int(val_clean)
                continue
            if key == "min_retweets" and val_clean.isdigit():
                parsed.min_retweets = int(val_clean)
                continue
            if key == "min_replies" and val_clean.isdigit():
                parsed.min_replies = int(val_clean)
                continue

        # Free-text token (handles #hashtag, $cashtag, hyphenated compounds)
        words = _FTS_WORD_RE.findall(body)
        if not words:
            continue
        if negated:
            parsed.negated_terms.append(" ".join(w.lower() for w in words))
        elif len(words) == 1:
            w = words[0].lower()
            current_clause.append(w)
            parsed.positive_terms.append(w)
        else:
            # Hyphenated / dotted compound (e.g. b-tree, gpt-5.2) -> phrase OR compact
            phrase = '"' + " ".join(w.lower() for w in words) + '"'
            current_clause.append(phrase)
            parsed.positive_terms.extend(w.lower() for w in words)

    flush_clause()
    return parsed


def _resolve_author_handles(
    conn: sqlite3.Connection,
    raw_authors: Sequence[str],
) -> Tuple[List[str], Dict[str, List[str]]]:
    """Resolve handles OR display names (e.g. 'roon' -> ['tszzl']) against local_tweets."""
    resolved: List[str] = []
    mapping: Dict[str, List[str]] = {}
    for raw in raw_authors:
        needle = raw.strip().lstrip("@").lower()
        if not needle:
            continue
        # 1. Exact handle hit
        exact_handle = conn.execute(
            "SELECT DISTINCT LOWER(author_screen_name) AS h FROM local_tweets WHERE LOWER(author_screen_name) = ? LIMIT 1",
            (needle,),
        ).fetchone()
        # 2. Exact display name hit (e.g. 'roon' -> 'tszzl')
        exact_name_rows = conn.execute(
            """
            SELECT LOWER(author_screen_name) AS h, COUNT(*) AS c
            FROM local_tweets
            WHERE LOWER(author_name) = ? AND author_screen_name != ''
            GROUP BY LOWER(author_screen_name)
            ORDER BY c DESC
            LIMIT 5
            """,
            (needle,),
        ).fetchall()

        hits: List[str] = []
        if exact_handle:
            hits.append(str(exact_handle["h"]))
        for r in exact_name_rows:
            h = str(r["h"])
            if h not in hits:
                hits.append(h)

        # 3. If still nothing, try prefix/substring on display name or handle (top 5 by bookmark+count)
        if not hits:
            fuzzy_rows = conn.execute(
                """
                SELECT LOWER(author_screen_name) AS h, COUNT(*) AS c,
                       SUM(CASE WHEN bookmarked = 1 THEN 3 ELSE 0 END + CASE WHEN favorited = 1 THEN 1 ELSE 0 END) AS aff
                FROM local_tweets
                WHERE author_screen_name != ''
                  AND (LOWER(author_screen_name) LIKE ? OR LOWER(author_name) LIKE ?)
                GROUP BY LOWER(author_screen_name)
                ORDER BY aff DESC, c DESC
                LIMIT 5
                """,
                (f"{needle}%", f"%{needle}%"),
            ).fetchall()
            hits = [str(r["h"]) for r in fuzzy_rows]

        if not hits:
            hits = [needle]
        mapping[needle] = hits
        for h in hits:
            if h not in resolved:
                resolved.append(h)
    return resolved, mapping


def _build_sql_filters(
    conn: sqlite3.Connection,
    parsed: ParsedQuery,
    *,
    bookmarks_only: bool = False,
    folder_override: str = "",
) -> Tuple[List[str], List[Any], Dict[str, List[str]]]:
    where: List[str] = []
    params: List[Any] = []
    resolved_authors_map: Dict[str, List[str]] = {}

    flags_in = set(parsed.flags_in)
    if bookmarks_only:
        flags_in.add("bookmarked")

    if "bookmarked" in flags_in:
        where.append("(t.bookmarked = 1 OR t.bookmark_folder_id != '' OR t.bookmark_folder_name != '')")
    if "bookmarked" in parsed.flags_out:
        where.append("(t.bookmarked = 0 AND t.bookmark_folder_id = '' AND t.bookmark_folder_name = '')")

    if "liked" in flags_in:
        where.append("t.favorited = 1")
    if "liked" in parsed.flags_out:
        where.append("t.favorited = 0")

    if "media" in flags_in or "images" in flags_in or "videos" in flags_in:
        where.append("t.has_media = 1")
    if "media" in parsed.flags_out:
        where.append("t.has_media = 0")

    if "quote" in flags_in:
        where.append("(t.is_quote = 1 OR t.quoted_text != '')")
    if "quote" in parsed.flags_out:
        where.append("(t.is_quote = 0 AND t.quoted_text = '')")

    if "reply" in flags_in or "replies" in flags_in:
        where.append("t.in_reply_to_status_id != ''")
    if "reply" in parsed.flags_out or "replies" in parsed.flags_out:
        where.append("t.in_reply_to_status_id = ''")

    if "retweet" in flags_in:
        where.append("t.is_retweet = 1")
    if "retweet" in parsed.flags_out:
        where.append("t.is_retweet = 0")

    if "links" in flags_in:
        where.append("t.urls_text != ''")
    if "links" in parsed.flags_out:
        where.append("t.urls_text = ''")

    if "ocr" in flags_in:
        where.append("t.ocr_text != ''")
    if "card" in flags_in:
        where.append("t.card_text != ''")
    if "alt" in flags_in:
        where.append("t.alt_text != ''")

    if parsed.authors_in:
        handles, rmap = _resolve_author_handles(conn, parsed.authors_in)
        resolved_authors_map.update(rmap)
        placeholders = ",".join("?" for _ in handles)
        where.append(f"LOWER(t.author_screen_name) IN ({placeholders})")
        params.extend(handles)

    if parsed.authors_out:
        handles_out, _ = _resolve_author_handles(conn, parsed.authors_out)
        placeholders = ",".join("?" for _ in handles_out)
        where.append(f"LOWER(t.author_screen_name) NOT IN ({placeholders})")
        params.extend(handles_out)

    folders_in = list(parsed.folders_in)
    if folder_override.strip():
        folders_in.append(folder_override.strip())
    if folders_in:
        folder_ors: List[str] = []
        for fval in folders_in:
            if fval.isdigit():
                folder_ors.append("t.bookmark_folder_id = ?")
                params.append(fval)
            else:
                folder_ors.append("LOWER(t.bookmark_folder_name) LIKE ?")
                params.append(f"%{fval.lower()}%")
        where.append("(" + " OR ".join(folder_ors) + ")")

    for fval in parsed.folders_out:
        if fval.isdigit():
            where.append("t.bookmark_folder_id != ?")
            params.append(fval)
        else:
            where.append("LOWER(t.bookmark_folder_name) NOT LIKE ?")
            params.append(f"%{fval.lower()}%")

    for dom in parsed.domains_in:
        where.append("(LOWER(t.urls_text) LIKE ? OR LOWER(t.full_text) LIKE ? OR LOWER(t.card_text) LIKE ?)")
        like = f"%{dom}%"
        params.extend([like, like, like])
    for dom in parsed.domains_out:
        where.append("(LOWER(t.urls_text) NOT LIKE ? AND LOWER(t.full_text) NOT LIKE ?)")
        like = f"%{dom}%"
        params.extend([like, like])

    for u in parsed.urls_in:
        where.append("(LOWER(t.urls_text) LIKE ? OR LOWER(t.full_text) LIKE ?)")
        like = f"%{u}%"
        params.extend([like, like])

    if parsed.langs_in:
        placeholders = ",".join("?" for _ in parsed.langs_in)
        where.append(f"LOWER(t.lang) IN ({placeholders})")
        params.extend(parsed.langs_in)

    if parsed.conversation_id:
        where.append("(t.conversation_id = ? OR t.tweet_id = ?)")
        params.extend([parsed.conversation_id, parsed.conversation_id])

    if parsed.since_ms is not None:
        where.append("t.created_at_ms >= ?")
        params.append(parsed.since_ms)
    if parsed.until_ms is not None:
        where.append("t.created_at_ms < ?")
        params.append(parsed.until_ms)

    if parsed.min_likes is not None:
        where.append("t.favorite_count >= ?")
        params.append(parsed.min_likes)
    if parsed.min_bookmarks is not None:
        where.append("t.bookmark_count >= ?")
        params.append(parsed.min_bookmarks)
    if parsed.min_retweets is not None:
        where.append("t.retweet_count >= ?")
        params.append(parsed.min_retweets)
    if parsed.min_replies is not None:
        where.append("t.reply_count >= ?")
        params.append(parsed.min_replies)

    for neg in parsed.negated_terms:
        where.append(
            "(LOWER(t.full_text) NOT LIKE ? AND LOWER(t.quoted_text) NOT LIKE ? AND LOWER(t.card_text) NOT LIKE ?)"
        )
        like = f"%{neg}%"
        params.extend([like, like, like])

    return where, params, resolved_authors_map


def _row_to_result(row: sqlite3.Row, *, score: float = 0.0, include_raw: bool = False) -> Dict[str, Any]:
    tid = str(row["tweet_id"])
    handle = str(row["author_screen_name"] or "")
    created_ms = int(row["created_at_ms"] or 0)
    activity_ms = max(
        int(row["bookmarked_at_ms"] or 0),
        int(row["liked_at_ms"] or 0),
        int(row["last_seen_ms"] or 0),
        created_ms,
    )
    urls = [u for u in str(row["urls_text"] or "").split(" ") if u]
    item: Dict[str, Any] = {
        "tweet_id": tid,
        "url": f"https://x.com/{handle}/status/{tid}" if handle else f"https://x.com/i/status/{tid}",
        "author_screen_name": handle,
        "author_name": str(row["author_name"] or ""),
        "created_at": _format_iso_date(created_ms),
        "created_at_ms": created_ms,
        "activity_at_ms": activity_ms,
        "full_text": str(row["full_text"] or ""),
        "quoted_text": str(row["quoted_text"] or ""),
        "card_text": str(row["card_text"] or ""),
        "alt_text": str(row["alt_text"] or ""),
        "ocr_text": str(row["ocr_text"] or ""),
        "urls": urls,
        "conversation_id": str(row["conversation_id"] or ""),
        "in_reply_to_status_id": str(row["in_reply_to_status_id"] or ""),
        "bookmark_folder_id": str(row["bookmark_folder_id"] or ""),
        "bookmark_folder_name": str(row["bookmark_folder_name"] or ""),
        "bookmarked": bool(row["bookmarked"] or row["bookmark_folder_id"] or row["bookmark_folder_name"]),
        "favorited": bool(row["favorited"]),
        "has_media": bool(row["has_media"]),
        "favorite_count": int(row["favorite_count"] or 0),
        "retweet_count": int(row["retweet_count"] or 0),
        "reply_count": int(row["reply_count"] or 0),
        "bookmark_count": int(row["bookmark_count"] or 0),
        "score": round(score, 4),
    }
    if include_raw:
        raw_str = row["raw_json"]
        if raw_str:
            try:
                raw_obj = json.loads(raw_str)
                item["media"] = _extract_media_urls(raw_obj)
            except Exception:
                item["media"] = []
    return item


def _attach_thread_counts(conn: sqlite3.Connection, results: List[Dict[str, Any]]) -> None:
    conv_ids = sorted({r["conversation_id"] for r in results if r.get("conversation_id")})
    if not conv_ids:
        return
    placeholders = ",".join("?" for _ in conv_ids)
    rows = conn.execute(
        f"SELECT conversation_id, COUNT(*) AS cnt FROM local_tweets WHERE conversation_id IN ({placeholders}) GROUP BY conversation_id",
        conv_ids,
    ).fetchall()
    counts = {str(r["conversation_id"]): int(r["cnt"]) for r in rows}
    for item in results:
        cid = item.get("conversation_id") or ""
        if cid and counts.get(cid, 0) > 1:
            item["thread_tweets"] = counts[cid]


def search_archive(
    db_path: Path,
    query: str,
    *,
    limit: int = 15,
    bookmarks_only: bool = False,
    folder: str = "",
    sort: str = "relevance",
    include_media: bool = False,
) -> Dict[str, Any]:
    started = time.perf_counter()
    clamped_limit = max(1, min(200, int(limit or 15)))
    now = _now_ms()
    parsed = parse_search_query(query, now_ms=now)

    conn = open_db(db_path, read_only=True)
    try:
        where_clauses, filter_params, resolved_authors = _build_sql_filters(
            conn, parsed, bookmarks_only=bookmarks_only, folder_override=folder
        )

        # Case A: Filter-only query (no free-text keywords) -> fast indexed SQL query
        if not parsed.clauses:
            where_sql = ("WHERE " + " AND ".join(where_clauses)) if where_clauses else ""
            if sort == "likes":
                order_sql = "ORDER BY t.favorite_count DESC, t.created_at_ms DESC"
            elif sort == "bookmarks":
                order_sql = "ORDER BY t.bookmark_count DESC, t.created_at_ms DESC"
            else:
                order_sql = "ORDER BY MAX(t.bookmarked_at_ms, t.liked_at_ms, t.created_at_ms) DESC"

            total_matches = int(
                conn.execute(f"SELECT COUNT(*) FROM local_tweets t {where_sql}", filter_params).fetchone()[0]
            )
            rows = conn.execute(
                f"""
                SELECT t.*
                FROM local_tweets t
                {where_sql}
                {order_sql}
                LIMIT ?
                """,
                [*filter_params, clamped_limit],
            ).fetchall()
            results = [_row_to_result(r, score=1.0, include_raw=include_media) for r in rows]
            _attach_thread_counts(conn, results)
            return {
                "ok": True,
                "query": parsed.raw,
                "mode": "filter_only",
                "total_matches": total_matches,
                "returned": len(results),
                "resolved_authors": resolved_authors,
                "elapsed_ms": round((time.perf_counter() - started) * 1000.0, 2),
                "results": results,
            }

        # Case B: FTS5 BM25F + recency + personal-intent + thread-diversity re-ranking
        def build_fts_expr(clauses: List[List[str]], *, expand_synonyms: bool = False) -> str:
            clause_strs: List[str] = []
            for cl in clauses:
                parts: List[str] = []
                for term in cl:
                    if expand_synonyms and not term.startswith('"') and term in _SYNONYM_MAP:
                        syns = _SYNONYM_MAP[term]
                        syn_exprs = [f'"{s}"' if " " in s else s for s in syns]
                        parts.append("(" + " OR ".join([term, *syn_exprs]) + ")")
                    else:
                        parts.append(term)
                if parts:
                    clause_strs.append("(" + " AND ".join(parts) + ")" if len(clauses) > 1 else " AND ".join(parts))
            return " OR ".join(clause_strs)

        def run_fts(match_expr: str, fetch_limit: int) -> List[sqlite3.Row]:
            all_where = ["local_tweets_fts MATCH ?", *where_clauses]
            sql = f"""
                SELECT
                    t.*,
                    bm25(local_tweets_fts, 0.0, 1.35, 1.25, 1.15, 1.15, 1.65, 1.35, 0.90, 0.45) AS raw_bm25
                FROM local_tweets_fts
                JOIN local_tweets t ON t.tweet_id = local_tweets_fts.tweet_id
                WHERE {" AND ".join(all_where)}
                ORDER BY raw_bm25 ASC
                LIMIT ?
            """
            return conn.execute(sql, [match_expr, *filter_params, fetch_limit]).fetchall()

        fetch_cap = min(600, max(clamped_limit * 6, 150))
        strict_expr = build_fts_expr(parsed.clauses, expand_synonyms=False)
        rows = run_fts(strict_expr, fetch_cap)
        mode = "fts5_and"

        # Conservative synonym expansion if strict query is sparse
        if len(rows) < min(clamped_limit, 10):
            syn_expr = build_fts_expr(parsed.clauses, expand_synonyms=True)
            if syn_expr != strict_expr:
                syn_rows = run_fts(syn_expr, fetch_cap)
                if len(syn_rows) > len(rows):
                    seen_ids = {str(r["tweet_id"]) for r in rows}
                    rows = list(rows) + [r for r in syn_rows if str(r["tweet_id"]) not in seen_ids]
                    mode = "fts5_and+synonyms"

        # OR fallback for multi-term queries with very few strict hits
        if len(rows) < min(clamped_limit, 8) and len(parsed.positive_terms) >= 2:
            or_expr = " OR ".join(dict.fromkeys(parsed.positive_terms))
            or_rows = run_fts(or_expr, fetch_cap)
            if len(or_rows) > len(rows):
                seen_ids = {str(r["tweet_id"]) for r in rows}
                rows = list(rows) + [r for r in or_rows if str(r["tweet_id"]) not in seen_ids]
                mode = f"{mode}+or_fallback"

        # Prefix / substring fallback when FTS5 finds 0 hits (catches partial stems / prefixes)
        if not rows and parsed.positive_terms:
            prefix_terms = [f"{t}*" for t in parsed.positive_terms if len(t) >= 3]
            if prefix_terms:
                try:
                    rows = run_fts(" AND ".join(prefix_terms), fetch_cap)
                    if rows:
                        mode = "fts5_prefix"
                except sqlite3.OperationalError:
                    pass

        # Score with BM25F + multiplicative recency + personal intent + passive reply dampening
        scored_raw: List[Tuple[float, sqlite3.Row]] = []
        for r in rows:
            base_bm25 = max(0.05, -float(r["raw_bm25"]))
            post_ms = int(r["created_at_ms"] or 0)
            activity_ms = max(
                int(r["bookmarked_at_ms"] or 0),
                int(r["liked_at_ms"] or 0),
                int(r["last_seen_ms"] or 0),
                post_ms,
            )
            cache_age_days = max(0.0, (now - activity_ms) / 86_400_000.0) if activity_ms > 0 else 3650.0
            post_age_days = max(0.0, (now - post_ms) / 86_400_000.0) if post_ms > 0 else 3650.0
            recency_sig = 0.75 / (1.0 + cache_age_days / 14.0) + 0.25 / (1.0 + post_age_days / 90.0)
            recency_mult = 1.0 + 0.22 * recency_sig

            has_folder = bool(r["bookmark_folder_id"] or r["bookmark_folder_name"])
            is_bm = bool(r["bookmarked"] or has_folder)
            is_lk = bool(r["favorited"])
            if has_folder:
                intent_mult = 1.22
            elif is_bm:
                intent_mult = 1.16
            elif is_lk:
                intent_mult = 1.08
            else:
                intent_mult = 1.0

            is_passive_reply = bool(r["in_reply_to_status_id"]) and not is_bm and not is_lk
            reply_mult = 0.72 if is_passive_reply else 1.0

            score = base_bm25 * recency_mult * intent_mult * reply_mult
            scored_raw.append((score, r))

        # Apply thread-crowding dampening when not explicitly searching a single thread
        scored_raw.sort(key=lambda pair: pair[0], reverse=True)
        if not parsed.conversation_id and sort == "relevance":
            conv_seen: Dict[str, int] = {}
            diversified: List[Tuple[float, sqlite3.Row]] = []
            for sc, r in scored_raw:
                cid = str(r["conversation_id"] or "")
                if cid:
                    seen_n = conv_seen.get(cid, 0)
                    conv_seen[cid] = seen_n + 1
                    if seen_n > 0:
                        sc *= 0.68 ** seen_n
                diversified.append((sc, r))
            diversified.sort(key=lambda pair: pair[0], reverse=True)
            scored_raw = diversified
        elif sort == "recent":
            scored_raw.sort(
                key=lambda pair: max(
                    int(pair[1]["bookmarked_at_ms"] or 0),
                    int(pair[1]["liked_at_ms"] or 0),
                    int(pair[1]["created_at_ms"] or 0),
                ),
                reverse=True,
            )
        elif sort == "likes":
            scored_raw.sort(key=lambda pair: int(pair[1]["favorite_count"] or 0), reverse=True)
        elif sort == "bookmarks":
            scored_raw.sort(key=lambda pair: int(pair[1]["bookmark_count"] or 0), reverse=True)

        top = scored_raw[:clamped_limit]
        results = [_row_to_result(r, score=sc, include_raw=include_media) for sc, r in top]
        _attach_thread_counts(conn, results)
        return {
            "ok": True,
            "query": parsed.raw,
            "mode": mode,
            "total_matches": len(scored_raw),
            "returned": len(results),
            "resolved_authors": resolved_authors,
            "elapsed_ms": round((time.perf_counter() - started) * 1000.0, 2),
            "results": results,
        }
    finally:
        conn.close()


def get_thread(db_path: Path, tweet_id_or_url: str) -> Dict[str, Any]:
    started = time.perf_counter()
    tid = _extract_tweet_id(tweet_id_or_url)
    conn = open_db(db_path, read_only=True)
    try:
        seed = conn.execute("SELECT * FROM local_tweets WHERE tweet_id = ?", (tid,)).fetchone()
        conv_id = str(seed["conversation_id"]) if seed and seed["conversation_id"] else tid
        rows = conn.execute(
            """
            SELECT * FROM local_tweets
            WHERE conversation_id = ? OR tweet_id = ?
            ORDER BY created_at_ms ASC, CAST(tweet_id AS INTEGER) ASC
            """,
            (conv_id, conv_id),
        ).fetchall()
        return {
            "ok": True,
            "tweet_id": tid,
            "conversation_id": conv_id,
            "count": len(rows),
            "elapsed_ms": round((time.perf_counter() - started) * 1000.0, 2),
            "tweets": [_row_to_result(r, include_raw=True) for r in rows],
        }
    finally:
        conn.close()


def get_tweet(db_path: Path, tweet_id_or_url: str) -> Dict[str, Any]:
    started = time.perf_counter()
    tid = _extract_tweet_id(tweet_id_or_url)
    conn = open_db(db_path, read_only=True)
    try:
        row = conn.execute("SELECT * FROM local_tweets WHERE tweet_id = ?", (tid,)).fetchone()
        if not row:
            return {
                "ok": False,
                "tweet_id": tid,
                "error": f"Tweet {tid} not found in local archive.",
                "elapsed_ms": round((time.perf_counter() - started) * 1000.0, 2),
            }
        return {
            "ok": True,
            "tweet": _row_to_result(row, include_raw=True),
            "elapsed_ms": round((time.perf_counter() - started) * 1000.0, 2),
        }
    finally:
        conn.close()


def list_folders(db_path: Path) -> Dict[str, Any]:
    started = time.perf_counter()
    conn = open_db(db_path, read_only=True)
    try:
        rows = conn.execute(
            """
            SELECT
                bookmark_folder_id AS folder_id,
                MAX(bookmark_folder_name) AS folder_name,
                COUNT(*) AS tweet_count,
                MAX(MAX(bookmarked_at_ms, created_at_ms)) AS latest_ms
            FROM local_tweets
            WHERE bookmark_folder_id != '' OR bookmark_folder_name != ''
            GROUP BY COALESCE(NULLIF(bookmark_folder_id, ''), LOWER(bookmark_folder_name))
            ORDER BY tweet_count DESC, folder_name ASC
            """
        ).fetchall()
        folders = [
            {
                "folder_id": str(r["folder_id"] or ""),
                "folder_name": str(r["folder_name"] or r["folder_id"] or ""),
                "tweet_count": int(r["tweet_count"]),
                "latest_date": _format_iso_date(int(r["latest_ms"] or 0)),
            }
            for r in rows
        ]
        return {
            "ok": True,
            "count": len(folders),
            "elapsed_ms": round((time.perf_counter() - started) * 1000.0, 2),
            "folders": folders,
        }
    finally:
        conn.close()


def find_authors(db_path: Path, query: str = "", *, limit: int = 20) -> Dict[str, Any]:
    started = time.perf_counter()
    clamped = max(1, min(100, int(limit or 20)))
    needle = (query or "").strip().lstrip("@").lower()
    conn = open_db(db_path, read_only=True)
    try:
        if needle:
            rows = conn.execute(
                """
                SELECT
                    author_screen_name AS handle,
                    MAX(author_name) AS display_name,
                    COUNT(*) AS tweet_count,
                    SUM(CASE WHEN bookmarked = 1 OR bookmark_folder_id != '' THEN 1 ELSE 0 END) AS bookmark_count,
                    MAX(MAX(bookmarked_at_ms, liked_at_ms, created_at_ms)) AS latest_ms
                FROM local_tweets
                WHERE author_screen_name != ''
                  AND (LOWER(author_screen_name) LIKE ? OR LOWER(author_name) LIKE ?)
                GROUP BY LOWER(author_screen_name)
                ORDER BY
                    (CASE
                        WHEN LOWER(author_screen_name) = ? THEN 4
                        WHEN LOWER(author_name) = ? THEN 3
                        WHEN LOWER(author_screen_name) LIKE ? THEN 2
                        WHEN LOWER(author_name) LIKE ? THEN 1
                        ELSE 0
                    END) DESC,
                    bookmark_count DESC,
                    tweet_count DESC
                LIMIT ?
                """,
                (f"%{needle}%", f"%{needle}%", needle, needle, f"{needle}%", f"{needle}%", clamped),
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT
                    author_screen_name AS handle,
                    MAX(author_name) AS display_name,
                    COUNT(*) AS tweet_count,
                    SUM(CASE WHEN bookmarked = 1 OR bookmark_folder_id != '' THEN 1 ELSE 0 END) AS bookmark_count,
                    MAX(MAX(bookmarked_at_ms, liked_at_ms, created_at_ms)) AS latest_ms
                FROM local_tweets
                WHERE author_screen_name != ''
                GROUP BY LOWER(author_screen_name)
                ORDER BY bookmark_count DESC, tweet_count DESC
                LIMIT ?
                """,
                (clamped,),
            ).fetchall()
        authors = [
            {
                "handle": str(r["handle"]),
                "display_name": str(r["display_name"] or ""),
                "tweet_count": int(r["tweet_count"]),
                "bookmark_count": int(r["bookmark_count"] or 0),
                "latest_date": _format_iso_date(int(r["latest_ms"] or 0)),
            }
            for r in rows
        ]
        return {
            "ok": True,
            "query": needle,
            "count": len(authors),
            "elapsed_ms": round((time.perf_counter() - started) * 1000.0, 2),
            "authors": authors,
        }
    finally:
        conn.close()


def archive_stats(db_path: Path) -> Dict[str, Any]:
    started = time.perf_counter()
    conn = open_db(db_path, read_only=True)
    try:
        row = conn.execute(
            """
            SELECT
                COUNT(*) AS total_tweets,
                SUM(CASE WHEN bookmarked = 1 OR bookmark_folder_id != '' OR bookmark_folder_name != '' THEN 1 ELSE 0 END) AS bookmarked_tweets,
                SUM(CASE WHEN bookmark_folder_id != '' OR bookmark_folder_name != '' THEN 1 ELSE 0 END) AS foldered_tweets,
                SUM(CASE WHEN favorited = 1 THEN 1 ELSE 0 END) AS liked_tweets,
                SUM(CASE WHEN has_media = 1 THEN 1 ELSE 0 END) AS media_tweets,
                SUM(CASE WHEN card_text != '' THEN 1 ELSE 0 END) AS card_enriched,
                SUM(CASE WHEN ocr_text != '' THEN 1 ELSE 0 END) AS ocr_indexed,
                COUNT(DISTINCT LOWER(NULLIF(author_screen_name, ''))) AS unique_authors,
                MIN(NULLIF(created_at_ms, 0)) AS oldest_ms,
                MAX(created_at_ms) AS newest_ms,
                MAX(last_seen_ms) AS last_synced_ms
            FROM local_tweets
            """
        ).fetchone()
        users_count = int(conn.execute("SELECT COUNT(*) FROM local_users").fetchone()[0])
        size_mb = round(db_path.stat().st_size / (1024 * 1024), 2) if db_path.exists() else 0.0
        return {
            "ok": True,
            "db_path": str(db_path),
            "db_size_mb": size_mb,
            "counts": {
                "tweets": int(row["total_tweets"] or 0),
                "bookmarks": int(row["bookmarked_tweets"] or 0),
                "foldered_bookmarks": int(row["foldered_tweets"] or 0),
                "likes": int(row["liked_tweets"] or 0),
                "media_tweets": int(row["media_tweets"] or 0),
                "card_enriched": int(row["card_enriched"] or 0),
                "ocr_indexed": int(row["ocr_indexed"] or 0),
                "unique_authors": int(row["unique_authors"] or 0),
                "users": users_count,
            },
            "date_range": {
                "oldest": _format_iso_date(int(row["oldest_ms"] or 0)),
                "newest": _format_iso_date(int(row["newest_ms"] or 0)),
                "last_synced": _format_iso_date(int(row["last_synced_ms"] or 0)),
            },
            "elapsed_ms": round((time.perf_counter() - started) * 1000.0, 2),
        }
    finally:
        conn.close()


def sync_from_dexie_export(db_path: Path, backup_path: Path) -> Dict[str, Any]:
    """Import a Scrollmark/Dexie JSON export into the SQLite FTS5 cache idempotently."""
    started = time.perf_counter()
    if not backup_path.exists():
        raise FileNotFoundError(f"Backup file not found: {backup_path}")

    with backup_path.open("r", encoding="utf-8") as fh:
        payload = json.load(fh)

    tables_raw = payload.get("data", {}).get("data", []) if isinstance(payload, dict) else []
    tables: Dict[str, List[Dict[str, Any]]] = {}
    for entry in tables_raw:
        if isinstance(entry, dict):
            tname = entry.get("tableName") or entry.get("name")
            rows = entry.get("rows")
            if isinstance(tname, str) and isinstance(rows, list):
                tables[tname] = rows

    tweets = tables.get("tweets", [])
    users = tables.get("users", [])
    captures = tables.get("captures", [])

    # Build capture-backed bookmark & like maps so all BookmarksModule/LikesModule items are flagged.
    bookmarked_capture_ms: Dict[str, int] = {}
    liked_capture_ms: Dict[str, int] = {}
    for cap in captures:
        ext = _as_str(cap.get("extension"))
        key = _as_str(cap.get("data_key")).strip()
        ts = _as_int(cap.get("created_at"), 0)
        if not key:
            continue
        if ext == "BookmarksModule":
            if ts > bookmarked_capture_ms.get(key, 0):
                bookmarked_capture_ms[key] = ts
        elif ext == "LikesModule":
            if ts > liked_capture_ms.get(key, 0):
                liked_capture_ms[key] = ts

    now = _now_ms()
    tweet_rows: List[Tuple[Any, ...]] = []
    fts_rows: List[Tuple[Any, ...]] = []
    seen_ids: Set[str] = set()

    for tw in tweets:
        if not isinstance(tw, dict):
            continue
        legacy = _as_dict(tw.get("legacy"))
        tid = _as_str(tw.get("rest_id") or legacy.get("id_str") or tw.get("id_str")).strip()
        if not tid or tid in seen_ids:
            continue
        seen_ids.add(tid)

        core = _as_dict(tw.get("core"))
        user_res = _as_dict(_as_dict(core.get("user_results")).get("result"))
        u_core = _as_dict(user_res.get("core"))
        u_leg = _as_dict(user_res.get("legacy"))
        author_id = _as_str(user_res.get("rest_id") or legacy.get("user_id_str")).strip()
        author_screen_name = _as_str(u_core.get("screen_name") or u_leg.get("screen_name") or core.get("screen_name")).strip()
        author_name = _as_str(u_core.get("name") or u_leg.get("name") or core.get("name")).strip()

        full_text = _extract_full_text(tw)
        card_text = _extract_card_text(tw)
        alt_text = _extract_alt_text(tw)
        quoted_text = _extract_quoted_text(tw)
        urls_text = _extract_urls_text(tw)

        priv = _as_dict(tw.get("twe_private_fields"))
        created_at = _as_str(legacy.get("created_at"))
        created_at_ms = _as_int(priv.get("created_at"), 0) or _parse_twitter_created_at_ms(created_at, tid)
        updated_at_ms = _as_int(priv.get("updated_at"), 0) or created_at_ms or now

        folder_id = _as_str(tw.get("__bookmark_folder_id")).strip()
        folder_name = _as_str(tw.get("__bookmark_folder_name")).strip()
        bm_at_ms = _as_int(tw.get("__bookmarked_at_ms"), 0) or bookmarked_capture_ms.get(tid, 0)
        lk_at_ms = _as_int(tw.get("__liked_at_ms"), 0) or liked_capture_ms.get(tid, 0)
        bookmarked = 1 if (legacy.get("bookmarked") or folder_id or folder_name or tid in bookmarked_capture_ms) else 0
        favorited = 1 if (legacy.get("favorited") or tid in liked_capture_ms) else 0

        media_list = (
            _as_dict(legacy.get("extended_entities")).get("media")
            or _as_dict(legacy.get("entities")).get("media")
            or []
        )
        has_media = 1 if (isinstance(media_list, list) and len(media_list) > 0) or _as_int(priv.get("media_count"), 0) > 0 else 0
        is_quote = 1 if (tw.get("quoted_status_result") or legacy.get("is_quote_status") or quoted_text) else 0
        is_retweet = 1 if (legacy.get("retweeted_status_result") or full_text.startswith("RT @")) else 0

        conv_id = _as_str(legacy.get("conversation_id_str") or tw.get("conversation_id_str")).strip()
        in_reply_to = _as_str(legacy.get("in_reply_to_status_id_str")).strip()
        lang = _as_str(legacy.get("lang")).strip()

        raw_json = json.dumps(tw, ensure_ascii=False, separators=(",", ":"))
        tweet_rows.append(
            (
                tid,
                author_id,
                author_screen_name,
                author_name,
                full_text,
                card_text,
                alt_text,
                "",  # ocr_text preserved on conflict if existing
                quoted_text,
                urls_text,
                created_at,
                created_at_ms,
                lang,
                conv_id,
                in_reply_to,
                folder_id,
                folder_name,
                _as_int(legacy.get("favorite_count"), 0),
                _as_int(legacy.get("retweet_count"), 0),
                _as_int(legacy.get("reply_count"), 0),
                _as_int(legacy.get("bookmark_count"), 0),
                has_media,
                bookmarked,
                favorited,
                is_quote,
                is_retweet,
                bm_at_ms,
                lk_at_ms,
                "dexie_export",
                "default",
                raw_json,
                _as_int(priv.get("first_cached_at"), 0) or updated_at_ms or now,
                updated_at_ms or now,
            )
        )
        fts_rows.append(
            (
                tid,
                full_text,
                card_text,
                alt_text,
                "",
                author_screen_name,
                author_name,
                folder_name,
                quoted_text,
            )
        )

    user_rows: List[Tuple[Any, ...]] = []
    seen_users: Set[str] = set()
    for u in users:
        if not isinstance(u, dict):
            continue
        uid = _as_str(u.get("rest_id")).strip()
        if not uid or uid in seen_users:
            continue
        seen_users.add(uid)
        u_core = _as_dict(u.get("core"))
        u_leg = _as_dict(u.get("legacy"))
        user_rows.append(
            (
                uid,
                _as_str(u_core.get("screen_name") or u_leg.get("screen_name")).strip(),
                _as_str(u_core.get("name") or u_leg.get("name")).strip(),
                _as_str(u_leg.get("description")).strip(),
                _as_int(u_leg.get("followers_count"), 0),
                _as_int(u_leg.get("friends_count"), 0),
                1 if u_leg.get("verified") else 0,
                1 if u.get("is_blue_verified") else 0,
                "dexie_export",
                "default",
                json.dumps(u, ensure_ascii=False, separators=(",", ":")),
                now,
                now,
            )
        )

    conn = open_db(db_path, read_only=False)
    try:
        conn.execute("BEGIN")
        conn.executemany(
            """
            INSERT INTO local_tweets (
                tweet_id, author_id, author_screen_name, author_name, full_text,
                card_text, alt_text, ocr_text, quoted_text, urls_text,
                created_at, created_at_ms, lang, conversation_id, in_reply_to_status_id,
                bookmark_folder_id, bookmark_folder_name,
                favorite_count, retweet_count, reply_count, bookmark_count,
                has_media, bookmarked, favorited, is_quote, is_retweet,
                bookmarked_at_ms, liked_at_ms, source, namespace, raw_json,
                first_seen_ms, last_seen_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(tweet_id) DO UPDATE SET
                author_id = CASE WHEN excluded.author_id != '' THEN excluded.author_id ELSE local_tweets.author_id END,
                author_screen_name = CASE WHEN excluded.author_screen_name != '' THEN excluded.author_screen_name ELSE local_tweets.author_screen_name END,
                author_name = CASE WHEN excluded.author_name != '' THEN excluded.author_name ELSE local_tweets.author_name END,
                full_text = CASE WHEN LENGTH(excluded.full_text) >= LENGTH(local_tweets.full_text) THEN excluded.full_text ELSE local_tweets.full_text END,
                card_text = CASE WHEN excluded.card_text != '' THEN excluded.card_text ELSE local_tweets.card_text END,
                alt_text = CASE WHEN excluded.alt_text != '' THEN excluded.alt_text ELSE local_tweets.alt_text END,
                ocr_text = CASE WHEN excluded.ocr_text != '' THEN excluded.ocr_text ELSE local_tweets.ocr_text END,
                quoted_text = CASE WHEN excluded.quoted_text != '' THEN excluded.quoted_text ELSE local_tweets.quoted_text END,
                urls_text = CASE WHEN excluded.urls_text != '' THEN excluded.urls_text ELSE local_tweets.urls_text END,
                bookmark_folder_id = CASE WHEN excluded.bookmark_folder_id != '' THEN excluded.bookmark_folder_id ELSE local_tweets.bookmark_folder_id END,
                bookmark_folder_name = CASE WHEN excluded.bookmark_folder_name != '' THEN excluded.bookmark_folder_name ELSE local_tweets.bookmark_folder_name END,
                favorite_count = MAX(local_tweets.favorite_count, excluded.favorite_count),
                retweet_count = MAX(local_tweets.retweet_count, excluded.retweet_count),
                reply_count = MAX(local_tweets.reply_count, excluded.reply_count),
                bookmark_count = MAX(local_tweets.bookmark_count, excluded.bookmark_count),
                has_media = MAX(local_tweets.has_media, excluded.has_media),
                bookmarked = MAX(local_tweets.bookmarked, excluded.bookmarked),
                favorited = MAX(local_tweets.favorited, excluded.favorited),
                is_quote = MAX(local_tweets.is_quote, excluded.is_quote),
                is_retweet = MAX(local_tweets.is_retweet, excluded.is_retweet),
                bookmarked_at_ms = MAX(local_tweets.bookmarked_at_ms, excluded.bookmarked_at_ms),
                liked_at_ms = MAX(local_tweets.liked_at_ms, excluded.liked_at_ms),
                last_seen_ms = MAX(local_tweets.last_seen_ms, excluded.last_seen_ms)
            """,
            tweet_rows,
        )
        if user_rows:
            conn.executemany(
                """
                INSERT INTO local_users (
                    user_id, screen_name, name, description,
                    followers_count, following_count, verified, blue_verified,
                    source, namespace, raw_json, first_seen_ms, last_seen_ms
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(user_id) DO UPDATE SET
                    screen_name = CASE WHEN excluded.screen_name != '' THEN excluded.screen_name ELSE local_users.screen_name END,
                    name = CASE WHEN excluded.name != '' THEN excluded.name ELSE local_users.name END,
                    description = CASE WHEN excluded.description != '' THEN excluded.description ELSE local_users.description END,
                    last_seen_ms = excluded.last_seen_ms
                """,
                user_rows,
            )

        # Rebuild FTS5 cleanly from merged local_tweets so preserved OCR/card fields stay indexed
        conn.execute("DELETE FROM local_tweets_fts")
        conn.execute(
            """
            INSERT INTO local_tweets_fts (
                tweet_id, body_text, card_text, alt_text, ocr_text,
                author_screen_name, author_name, folder_name, quoted_text
            )
            SELECT
                tweet_id, full_text, card_text, alt_text, ocr_text,
                author_screen_name, author_name, bookmark_folder_name, quoted_text
            FROM local_tweets
            """
        )
        conn.execute("COMMIT")
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()

    stats = archive_stats(db_path)
    stats["synced_from"] = str(backup_path)
    stats["imported_tweets"] = len(tweet_rows)
    stats["imported_users"] = len(user_rows)
    stats["sync_elapsed_s"] = round(time.perf_counter() - started, 2)
    return stats


def _format_search_markdown(result: Mapping[str, Any], *, full: bool = False) -> str:
    items = result.get("results", [])
    header = (
        f"Scrollmark search: `{result.get('query', '')}` — "
        f"{result.get('returned', 0)}/{result.get('total_matches', 0)} matches "
        f"({result.get('elapsed_ms', 0)} ms, {result.get('mode', '')})"
    )
    resolved = result.get("resolved_authors") or {}
    if resolved:
        res_str = ", ".join(f"{k} -> {', '.join('@' + h for h in v)}" for k, v in resolved.items())
        header += f"\nResolved authors: {res_str}"
    if not items:
        return (
            header
            + "\n\nNo matching tweets found.\n"
            + 'Next: try looser terms, `scrollmark-search authors "<name>"`, `scrollmark-search folders`, or `scrollmark-search operators`.'
        )

    lines = [header, ""]
    for idx, item in enumerate(items, 1):
        name = item.get("author_name") or item.get("author_screen_name") or "unknown"
        handle = item.get("author_screen_name") or ""
        date = item.get("created_at") or ""
        badges: List[str] = []
        if item.get("bookmark_folder_name"):
            badges.append(f"folder:{item['bookmark_folder_name']}")
        elif item.get("bookmarked"):
            badges.append("bookmarked")
        if item.get("favorited"):
            badges.append("liked")
        if item.get("has_media"):
            badges.append("media")
        if item.get("thread_tweets", 0) > 1:
            badges.append(f"thread:{item['thread_tweets']}")
        badge_str = f" [{' · '.join(badges)}]" if badges else ""
        metrics = f"♥ {item.get('favorite_count', 0)} · 🔖 {item.get('bookmark_count', 0)}"
        lines.append(f"### {idx}. {name} (@{handle}) · {date}{badge_str} · {metrics}")

        body = (item.get("full_text") or "").strip()
        if not full and len(body) > 900:
            body = body[:900].rstrip() + "…"
        if body:
            lines.append(body)

        if item.get("quoted_text"):
            qt = item["quoted_text"].strip()
            if not full and len(qt) > 400:
                qt = qt[:400].rstrip() + "…"
            lines.append(f"> Quoted: {qt}")

        if item.get("card_text"):
            lines.append(f"- Card: {item['card_text']}")
        if item.get("alt_text"):
            lines.append(f"- Alt: {item['alt_text']}")
        if item.get("ocr_text"):
            lines.append(f"- OCR: {item['ocr_text']}")
        if item.get("urls"):
            lines.append("- Links: " + ", ".join(item["urls"][:4]))
        thread_hint = (
            f" · thread: {item['thread_tweets']} archived (`scrollmark-search thread {item['tweet_id']}`)"
            if item.get("thread_tweets", 0) > 1
            else ""
        )
        lines.append(f"- URL: {item['url']} (id: `{item['tweet_id']}`{thread_hint})")
        lines.append("")

    total = int(result.get("total_matches", 0))
    returned = int(result.get("returned", 0))
    if total > returned:
        lines.append(
            f"Showing {returned} of {total} matches. Rerun with `-n {min(100, returned * 2)}` or narrow with `folder:`, `@author`, `since:`, or `-is:reply`."
        )
    return "\n".join(lines).rstrip()


def _format_thread_markdown(result: Mapping[str, Any]) -> str:
    tweets = result.get("tweets", [])
    lines = [
        f"Thread `{result.get('conversation_id')}` — {result.get('count', 0)} archived tweets ({result.get('elapsed_ms', 0)} ms)",
        "",
    ]
    for idx, t in enumerate(tweets, 1):
        lines.append(
            f"{idx}. **{t.get('author_name') or t.get('author_screen_name')}** (@{t.get('author_screen_name')}) · {t.get('created_at')} · `{t.get('tweet_id')}`"
        )
        if t.get("full_text"):
            lines.append(t["full_text"].strip())
        if t.get("quoted_text"):
            lines.append(f"> Quoted: {t['quoted_text'].strip()}")
        if t.get("urls"):
            lines.append("- Links: " + ", ".join(t["urls"]))
        lines.append(f"- {t['url']}")
        lines.append("")
    return "\n".join(lines).rstrip()


def _format_folders_markdown(result: Mapping[str, Any]) -> str:
    lines = [f"Bookmark folders ({result.get('count', 0)} total, {result.get('elapsed_ms', 0)} ms):", ""]
    for f in result.get("folders", []):
        lines.append(f"- **{f['folder_name']}** (`{f['folder_id']}`) — {f['tweet_count']} bookmarks (latest {f['latest_date']})")
    return "\n".join(lines)


def _format_authors_markdown(result: Mapping[str, Any]) -> str:
    q = result.get("query") or "(top)"
    lines = [f"Authors matching `{q}` ({result.get('count', 0)} shown, {result.get('elapsed_ms', 0)} ms):", ""]
    for a in result.get("authors", []):
        dn = f" ({a['display_name']})" if a.get("display_name") and a["display_name"].lower() != a["handle"].lower() else ""
        lines.append(f"- **@{a['handle']}**{dn} — {a['tweet_count']} tweets, {a['bookmark_count']} bookmarks (latest {a['latest_date']})")
    return "\n".join(lines)


def _format_stats_markdown(result: Mapping[str, Any]) -> str:
    c = result.get("counts", {})
    dr = result.get("date_range", {})
    return (
        f"Scrollmark SQLite archive: `{result.get('db_path')}` ({result.get('db_size_mb')} MB)\n"
        f"- Tweets: {c.get('tweets', 0):,} ({c.get('unique_authors', 0):,} authors)\n"
        f"- Bookmarks: {c.get('bookmarks', 0):,} ({c.get('foldered_bookmarks', 0):,} in folders)\n"
        f"- Likes: {c.get('likes', 0):,}\n"
        f"- Media tweets: {c.get('media_tweets', 0):,} | Card-enriched: {c.get('card_enriched', 0):,} | OCR-indexed: {c.get('ocr_indexed', 0):,}\n"
        f"- Date range: {dr.get('oldest') or '?'} to {dr.get('newest') or '?'} (last synced {dr.get('last_synced') or '?'})"
    )


_OPERATORS_HELP = """Scrollmark query operators (combine freely with free text):
  State:   is:bookmarked  is:liked  is:media  is:quote  is:reply  is:retweet  has:links  has:ocr  has:card  has:alt
           Prefix with `-` to negate (e.g. -is:reply -is:retweet)
  Author:  @handle  from:handle  -@handle  (resolves display names too, e.g. @roon -> @tszzl)
  Folder:  folder:name  folder:"Multi Word"  -folder:Funny
  Links:   domain:github.com  url:arxiv  -domain:youtube.com
  Dates:   since:7d  since:30d  since:today  since:yesterday  since:2026-10  since:2026-10-15  until:2026-12-01
  Metrics: min_likes:100  min_bookmarks:50  min_retweets:20  min_replies:5
  Thread:  conversation_id:<id>   lang:en
  Logic:   "exact phrase"   termA OR termB   -exclude   -"excluded phrase"
"""

# ---------------------------------------------------------------------------
# Zero-dependency stdio MCP server (Golden Path: 3 family tools + family map)
# ---------------------------------------------------------------------------

_READONLY_ANNOTATIONS = {
    "readOnlyHint": True,
    "destructiveHint": False,
    "idempotentHint": True,
    "openWorldHint": False,
}

_MCP_INSTRUCTIONS = (
    "Scrollmark local X/Twitter archive (SQLite FTS5). 3 read-only family tools.\n"
    "\n"
    "Families\n"
    "- Query: scrollmark_query (search tweets/bookmarks/likes/quotes with Twitter operators, display-name @author resolution, BM25F + recency + bookmark-intent ranking)\n"
    "- Inspect: scrollmark_inspect (action: tweet | thread — fetch full tweet metadata/media/OCR/card or chronological conversation thread by ID or x.com URL)\n"
    "- Browse: scrollmark_browse (action: folders | authors | stats — list bookmark folders, resolve author handles/display names, or check archive counts and freshness)\n"
    "\n"
    "Conventions\n"
    "- Operators inside query: is:bookmarked, is:liked, is:media, is:quote, -is:reply, @handle_or_name, from:, folder:\"Name\", domain:, since:30d, until:, min_likes:, \"phrase\", OR, -exclude.\n"
    "- Results include tweet_id, canonical x.com URL, and thread counts; pass tweet_id to scrollmark_inspect(action=\"thread\") when a hit belongs to a multi-tweet thread.\n"
    "- Syncing new browser exports is CLI-only (`scrollmark-search sync`); tell the user if stats show a stale archive."
)

_MCP_TOOLS = [
    {
        "name": "scrollmark_query",
        "description": (
            "Search local X/Twitter bookmarks, likes, folders, and cached tweets with operators, phrases, and author display-name resolution.\n"
            "Supports is:bookmarked, is:liked, is:media, is:quote, -is:reply, @author (e.g. @roon), from:, folder:\"Name\", domain:, since:7d, until:, min_likes:, \"phrase\", OR, -exclude."
        ),
        "annotations": _READONLY_ANNOTATIONS,
        "_meta": {
            "anthropic/searchHint": "search twitter x bookmarks likes tweets folders cached posts authors threads",
            "anthropic/alwaysLoad": True,
        },
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Search query with optional Twitter/Scrollmark operators"},
                "limit": {"type": "integer", "default": 15, "description": "Max results (1-100)"},
                "bookmarks_only": {"type": "boolean", "default": False, "description": "Restrict to bookmarked tweets"},
                "folder": {"type": "string", "default": "", "description": "Bookmark folder name or ID"},
                "sort": {"type": "string", "enum": ["relevance", "recent", "likes", "bookmarks"], "default": "relevance"},
                "full": {"type": "boolean", "default": False, "description": "Return untruncated tweet bodies"},
            },
            "required": ["query"],
        },
    },
    {
        "name": "scrollmark_inspect",
        "description": (
            "Inspect one archived tweet (full text, media URLs, OCR, alt, card) or fetch a full conversation thread.\n"
            "Actions: tweet (requires tweet_id), thread (requires tweet_id — tweet ID or x.com status URL)."
        ),
        "annotations": _READONLY_ANNOTATIONS,
        "_meta": {
            "anthropic/searchHint": "get inspect read tweet thread conversation replies media urls ocr alt card",
        },
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["tweet", "thread"], "description": "tweet: single post details; thread: full chronological conversation"},
                "tweet_id": {"type": "string", "description": "Tweet ID or https://x.com/.../status/<id> URL"},
            },
            "required": ["action", "tweet_id"],
        },
    },
    {
        "name": "scrollmark_browse",
        "description": (
            "Browse archive structure: list bookmark folders, resolve author handles/display names, or check archive stats and freshness.\n"
            "Actions: folders (no params), authors (optional query, limit), stats (no params)."
        ),
        "annotations": _READONLY_ANNOTATIONS,
        "_meta": {
            "anthropic/searchHint": "list browse bookmark folders authors handles display names stats counts freshness",
        },
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["folders", "authors", "stats"]},
                "query": {"type": "string", "default": "", "description": "For action=authors: handle or display name substring"},
                "limit": {"type": "integer", "default": 15, "description": "For action=authors: max authors"},
            },
            "required": ["action"],
        },
    },
]


def _run_mcp_server(db_path: Path) -> int:
    def send(msg: Dict[str, Any]) -> None:
        sys.stdout.write(json.dumps(msg, ensure_ascii=False) + "\n")
        sys.stdout.flush()

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError:
            continue
        req_id = req.get("id")
        method = req.get("method", "")
        params = req.get("params") or {}

        if method == "notifications/initialized":
            continue
        if method == "initialize":
            send(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "protocolVersion": "2024-11-05",
                        "capabilities": {"tools": {}},
                        "serverInfo": {"name": "scrollmark-search", "version": "2.0.0"},
                        "instructions": _MCP_INSTRUCTIONS,
                    },
                }
            )
            continue
        if method == "tools/list":
            send({"jsonrpc": "2.0", "id": req_id, "result": {"tools": _MCP_TOOLS}})
            continue
        if method == "tools/call":
            name = params.get("name", "")
            args = params.get("arguments") or {}
            try:
                if name == "scrollmark_query":
                    if "query" not in args:
                        raise ValueError("Missing required parameter 'query'. Params: query (required), limit, bookmarks_only, folder, sort, full.")
                    res = search_archive(
                        db_path,
                        str(args.get("query", "")),
                        limit=int(args.get("limit") or 15),
                        bookmarks_only=bool(args.get("bookmarks_only", False)),
                        folder=str(args.get("folder", "")),
                        sort=str(args.get("sort", "relevance")),
                    )
                    text = _format_search_markdown(res, full=bool(args.get("full", False)))
                elif name == "scrollmark_inspect":
                    action = str(args.get("action", "")).strip()
                    tid = str(args.get("tweet_id", "")).strip()
                    if action not in ("tweet", "thread") or not tid:
                        raise ValueError("Valid actions: 'tweet', 'thread'. Required params: action, tweet_id (tweet ID or x.com URL).")
                    if action == "thread":
                        res = get_thread(db_path, tid)
                        text = _format_thread_markdown(res)
                    else:
                        res = get_tweet(db_path, tid)
                        text = json.dumps(res, ensure_ascii=False, indent=2)
                elif name == "scrollmark_browse":
                    action = str(args.get("action", "")).strip()
                    if action == "folders":
                        text = _format_folders_markdown(list_folders(db_path))
                    elif action == "authors":
                        text = _format_authors_markdown(
                            find_authors(db_path, str(args.get("query", "")), limit=int(args.get("limit") or 15))
                        )
                    elif action == "stats":
                        text = _format_stats_markdown(archive_stats(db_path))
                    else:
                        raise ValueError("Valid actions: 'folders', 'authors' (optional: query, limit), 'stats'.")
                else:
                    raise ValueError(f"Unknown tool '{name}'. Available tools: scrollmark_query, scrollmark_inspect, scrollmark_browse.")
                send(
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {"content": [{"type": "text", "text": text}], "isError": False},
                    }
                )
            except Exception as exc:
                send(
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {"content": [{"type": "text", "text": f"Error: {exc}"}], "isError": True},
                    }
                )
            continue
        if req_id is not None:
            send(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32601, "message": f"Method not found: {method}"},
                }
            )
    return 0


# ---------------------------------------------------------------------------
# CLI Entrypoint
# ---------------------------------------------------------------------------

_KNOWN_SUBCOMMANDS = {"search", "bookmarks", "thread", "tweet", "folders", "authors", "stats", "operators", "sync", "mcp"}


def main(argv: Optional[Sequence[str]] = None) -> int:
    raw_argv = list(sys.argv[1:] if argv is None else argv)

    # Allow bare `scrollmark-search "is:bookmarked cuda" --limit 10` without typing `search`
    if raw_argv and raw_argv[0] not in _KNOWN_SUBCOMMANDS and not raw_argv[0].startswith("-"):
        raw_argv = ["search", *raw_argv]

    parser = argparse.ArgumentParser(
        prog="scrollmark-search",
        description="Instant local search over the Scrollmark X/Twitter archive (CLI + MCP).",
    )
    parser.add_argument("--db", help=f"SQLite archive path (default: $SCROLLMARK_DB or {DEFAULT_DB_PATH})")
    sub = parser.add_subparsers(dest="cmd")

    def add_common(p: argparse.ArgumentParser) -> None:
        p.add_argument("--db", dest="sub_db", help=argparse.SUPPRESS)
        p.add_argument("--json", action="store_true", help="Emit JSON instead of Markdown")

    p_search = sub.add_parser("search", help="Search tweets with Twitter/Scrollmark operators")
    add_common(p_search)
    p_search.add_argument("query", nargs="*", help="Query string (operators + keywords)")
    p_search.add_argument("-n", "--limit", type=int, default=15, help="Max results (default: 15)")
    p_search.add_argument("--bookmarks", action="store_true", help="Restrict to bookmarked tweets")
    p_search.add_argument("--folder", default="", help="Filter by bookmark folder name or ID")
    p_search.add_argument("--sort", choices=["relevance", "recent", "likes", "bookmarks"], default="relevance")
    p_search.add_argument("--full", action="store_true", help="Do not truncate long tweet bodies")
    p_search.add_argument("--media", action="store_true", help="Include media URLs in JSON output")

    p_bm = sub.add_parser("bookmarks", help="Search bookmarked tweets (shortcut for `search --bookmarks`)")
    add_common(p_bm)
    p_bm.add_argument("query", nargs="*", help="Optional query string")
    p_bm.add_argument("-n", "--limit", type=int, default=20)
    p_bm.add_argument("--folder", default="", help="Bookmark folder name or ID")
    p_bm.add_argument("--sort", choices=["relevance", "recent", "likes", "bookmarks"], default="relevance")
    p_bm.add_argument("--full", action="store_true")

    p_thread = sub.add_parser("thread", help="Fetch all archived tweets in a thread")
    add_common(p_thread)
    p_thread.add_argument("tweet_id", help="Tweet ID or x.com status URL")

    p_tweet = sub.add_parser("tweet", help="Fetch full details for one tweet")
    add_common(p_tweet)
    p_tweet.add_argument("tweet_id", help="Tweet ID or x.com status URL")

    p_folders = sub.add_parser("folders", help="List all bookmark folders")
    add_common(p_folders)

    p_authors = sub.add_parser("authors", help="Find authors by handle or display name")
    add_common(p_authors)
    p_authors.add_argument("query", nargs="*", help="Handle or display name filter")
    p_authors.add_argument("-n", "--limit", type=int, default=20)

    p_stats = sub.add_parser("stats", help="Show archive stats and freshness")
    add_common(p_stats)

    sub.add_parser("operators", help="Print supported query operators and syntax")

    p_sync = sub.add_parser("sync", help="Import/update SQLite cache from a Scrollmark Dexie JSON export")
    add_common(p_sync)
    p_sync.add_argument("backup", nargs="?", help="Path to twitter-web-exporter-*.json (auto-detects latest in ~/Downloads if omitted)")

    p_mcp = sub.add_parser("mcp", help="Run as a stdio MCP server")
    p_mcp.add_argument("--db", dest="sub_db", help=argparse.SUPPRESS)

    args = parser.parse_args(raw_argv)
    if not args.cmd:
        parser.print_help()
        return 0

    db_path = resolve_db_path(getattr(args, "sub_db", None) or args.db)

    try:
        if args.cmd == "operators":
            print(_OPERATORS_HELP.rstrip())
            return 0

        if args.cmd == "mcp":
            return _run_mcp_server(db_path)

        if args.cmd == "sync":
            backup = Path(args.backup).expanduser().resolve() if args.backup else find_latest_dexie_backup()
            if not backup:
                raise FileNotFoundError(
                    "No Scrollmark backup JSON found in ~/Downloads/. Pass an explicit path: "
                    "`scrollmark-search sync /path/to/twitter-web-exporter-*.json`"
                )
            res = sync_from_dexie_export(db_path, backup)
            if args.json:
                print(json.dumps(res, ensure_ascii=False, indent=2))
            else:
                print(f"Synced {res['imported_tweets']:,} tweets & {res['imported_users']:,} users from `{res['synced_from']}` in {res['sync_elapsed_s']}s.")
                print(_format_stats_markdown(res))
            return 0

        if args.cmd == "search":
            q = " ".join(args.query).strip()
            res = search_archive(
                db_path,
                q,
                limit=args.limit,
                bookmarks_only=args.bookmarks,
                folder=args.folder,
                sort=args.sort,
                include_media=args.media or args.json,
            )
            print(json.dumps(res, ensure_ascii=False, indent=2) if args.json else _format_search_markdown(res, full=args.full))
            return 0

        if args.cmd == "bookmarks":
            q = " ".join(args.query).strip()
            res = search_archive(
                db_path,
                q,
                limit=args.limit,
                bookmarks_only=True,
                folder=args.folder,
                sort=args.sort,
                include_media=args.json,
            )
            print(json.dumps(res, ensure_ascii=False, indent=2) if args.json else _format_search_markdown(res, full=args.full))
            return 0

        if args.cmd == "thread":
            res = get_thread(db_path, args.tweet_id)
            print(json.dumps(res, ensure_ascii=False, indent=2) if args.json else _format_thread_markdown(res))
            return 0

        if args.cmd == "tweet":
            res = get_tweet(db_path, args.tweet_id)
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0

        if args.cmd == "folders":
            res = list_folders(db_path)
            print(json.dumps(res, ensure_ascii=False, indent=2) if args.json else _format_folders_markdown(res))
            return 0

        if args.cmd == "authors":
            q = " ".join(args.query).strip()
            res = find_authors(db_path, q, limit=args.limit)
            print(json.dumps(res, ensure_ascii=False, indent=2) if args.json else _format_authors_markdown(res))
            return 0

        if args.cmd == "stats":
            res = archive_stats(db_path)
            print(json.dumps(res, ensure_ascii=False, indent=2) if args.json else _format_stats_markdown(res))
            return 0
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
