"""Lightweight zero-pairing SQLite ingest store for local personal archiving.

This module implements the opt-in local ingest seam requested in Issue #4.
It writes to dedicated queryable SQLite tables (``local_tweets``, ``local_users``,
``local_raw_events``) in WAL mode so it never interferes with the canonical
``/v1/*`` journal, checkpoints, or hash-chain invariants in ``store.py``.
"""
from __future__ import annotations

import json
import re
import sqlite3
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Mapping, Optional, Sequence, Tuple, Union

_FTS_TOKEN_RE = re.compile(r'"([^"]+)"|([A-Za-z0-9_]+)')
_CAMEL_BOUNDARY_RE = re.compile(r'(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])')


def _expand_compound_for_fts(text: str) -> str:
    """Append camelCase / snake_case sub-tokens so FTS5 matches FlashAttention -> flash attention."""
    if not text:
        return ""
    extras: List[str] = []
    seen = set()
    for match in re.finditer(r'[A-Za-z0-9_]{4,64}', text):
        word = match.group(0)
        if "_" not in word and (word.islower() or word.isupper()):
            continue
        parts = _CAMEL_BOUNDARY_RE.sub(" ", word.replace("_", " ")).split()
        if len(parts) < 2:
            continue
        for part in parts:
            low = part.lower()
            if len(low) >= 2 and low != word.lower() and low not in seen:
                seen.add(low)
                extras.append(low)
    if not extras:
        return text
    return f"{text} {' '.join(extras)}"


def _extract_card_text(raw: Mapping[str, Any]) -> str:
    card = _as_dict(raw.get("card"))
    card_legacy = _as_dict(card.get("legacy"))
    binding_values = card_legacy.get("binding_values")
    if not isinstance(binding_values, list):
        return ""
    parts: List[str] = []
    seen = set()

    def push(val: Any) -> None:
        s = _as_str(val)
        if s and s not in seen:
            seen.add(s)
            parts.append(s)

    for entry in binding_values:
        if not isinstance(entry, Mapping):
            continue
        key = _as_str(entry.get("key"))
        val = _as_dict(entry.get("value")).get("string_value")
        if not isinstance(val, str) or not val:
            continue
        if key in ("title", "description", "vanity_url"):
            push(val)
        elif key == "unified_card" and val.startswith("{"):
            try:
                parsed = json.loads(val)
                comps = _as_dict(parsed.get("component_objects"))
                for comp in comps.values():
                    data = _as_dict(_as_dict(comp).get("data"))
                    for field in ("title", "subtitle"):
                        item = data.get(field)
                        if isinstance(item, Mapping):
                            push(item.get("content"))
                        elif isinstance(item, str):
                            push(item)
            except ValueError:
                pass
    return " ".join(parts)


def _extract_media_alt_text(raw: Mapping[str, Any]) -> str:
    legacy = _as_dict(raw.get("legacy"))
    ext_entities = _as_dict(legacy.get("extended_entities"))
    entities = _as_dict(legacy.get("entities"))
    media = ext_entities.get("media") if isinstance(ext_entities.get("media"), list) else entities.get("media")
    if not isinstance(media, list):
        return ""
    parts: List[str] = []
    seen = set()
    for item in media:
        if not isinstance(item, Mapping):
            continue
        alt = _as_str(item.get("ext_alt_text")) or _as_str(item.get("alt_text"))
        if alt and alt not in seen:
            seen.add(alt)
            parts.append(alt)
    return " ".join(parts)


def _extract_quoted_text(raw: Mapping[str, Any]) -> str:
    qsr = _as_dict(raw.get("quoted_status_result"))
    q = _as_dict(qsr.get("result"))
    if not q:
        return ""
    q_priv = _as_dict(q.get("twe_private_fields"))
    q_note = _as_dict(_as_dict(_as_dict(q.get("note_tweet")).get("note_tweet_results")).get("result"))
    q_leg = _as_dict(q.get("legacy"))
    return (
        _as_str(q_priv.get("article_markdown"))
        or _as_str(q_note.get("text"))
        or _as_str(q_leg.get("full_text"))
        or _as_str(q_leg.get("text"))
    )


def _now_ms() -> int:
    return int(time.time() * 1000)


def _as_dict(value: Any) -> Dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _as_str(value: Any) -> str:
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, int) and not isinstance(value, bool):
        return str(value)
    return ""


def _as_int(value: Any, default: int = 0) -> int:
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(value)
    if isinstance(value, str):
        stripped = value.strip()
        if stripped:
            try:
                return int(float(stripped))
            except ValueError:
                return default
    return default


def _parse_created_at_ms(raw: str) -> int:
    if not raw:
        return 0
    # X GraphQL legacy format: "Tue Oct 10 12:00:00 +0000 2023"
    try:
        dt = datetime.strptime(raw, "%a %b %d %H:%M:%S %z %Y")
        return int(dt.timestamp() * 1000)
    except ValueError:
        pass
    # ISO-8601 fallback
    try:
        normalized = raw[:-1] + "+00:00" if raw.endswith("Z") else raw
        dt = datetime.fromisoformat(normalized)
        return int(dt.timestamp() * 1000)
    except ValueError:
        return 0


def _json_compact(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _extract_user_row(
    raw: Mapping[str, Any],
    *,
    source: str,
    namespace: str,
    now_ms: int,
) -> Optional[Tuple[Any, ...]]:
    core = _as_dict(raw.get("core"))
    legacy = _as_dict(raw.get("legacy"))
    verification = _as_dict(raw.get("verification"))

    user_id = (
        _as_str(raw.get("rest_id"))
        or _as_str(raw.get("user_id"))
        or _as_str(raw.get("id_str"))
        or _as_str(raw.get("id"))
    )
    if not user_id:
        return None

    screen_name = (
        _as_str(core.get("screen_name"))
        or _as_str(legacy.get("screen_name"))
        or _as_str(raw.get("screen_name"))
        or _as_str(raw.get("handle"))
    )
    name = (
        _as_str(core.get("name"))
        or _as_str(legacy.get("name"))
        or _as_str(raw.get("name"))
    )
    description = (
        _as_str(legacy.get("description"))
        or _as_str(raw.get("description"))
    )
    followers_count = _as_int(
        legacy.get("followers_count", raw.get("followers_count", 0))
    )
    following_count = _as_int(
        legacy.get("friends_count", raw.get("following_count", raw.get("friends_count", 0)))
    )
    verified = 1 if (
        bool(legacy.get("verified"))
        or bool(raw.get("verified"))
        or _as_str(verification.get("verified_type")).lower() == "verified"
    ) else 0
    blue_verified = 1 if bool(raw.get("is_blue_verified", raw.get("blue_verified"))) else 0

    return (
        user_id,
        screen_name,
        name,
        description,
        followers_count,
        following_count,
        verified,
        blue_verified,
        source,
        namespace,
        _json_compact(raw),
        now_ms,
        now_ms,
    )


def _extract_tweet_and_author(
    raw: Mapping[str, Any],
    *,
    source: str,
    namespace: str,
    now_ms: int,
) -> Tuple[Optional[Tuple[Any, ...]], Optional[Tuple[Any, ...]]]:
    legacy = _as_dict(raw.get("legacy"))
    core = _as_dict(raw.get("core"))
    user_results = _as_dict(core.get("user_results"))
    author_obj = _as_dict(user_results.get("result"))
    author_core = _as_dict(author_obj.get("core"))
    author_legacy = _as_dict(author_obj.get("legacy"))
    private_fields = _as_dict(raw.get("twe_private_fields"))
    note_tweet = _as_dict(_as_dict(_as_dict(raw.get("note_tweet")).get("note_tweet_results")).get("result"))
    article = _as_dict(_as_dict(_as_dict(raw.get("article")).get("article_results")).get("result"))

    tweet_id = (
        _as_str(raw.get("rest_id"))
        or _as_str(legacy.get("id_str"))
        or _as_str(raw.get("tweet_id"))
        or _as_str(raw.get("id_str"))
        or _as_str(raw.get("id"))
    )
    if not tweet_id:
        return None, None

    full_text = (
        _as_str(private_fields.get("article_markdown"))
        or _as_str(note_tweet.get("text"))
        or _as_str(legacy.get("full_text"))
        or _as_str(legacy.get("text"))
        or _as_str(raw.get("full_text"))
        or _as_str(raw.get("text"))
        or _as_str(article.get("title"))
    )

    author_id = (
        _as_str(author_obj.get("rest_id"))
        or _as_str(legacy.get("user_id_str"))
        or _as_str(raw.get("author_id"))
        or _as_str(raw.get("user_id"))
    )
    author_screen_name = (
        _as_str(author_core.get("screen_name"))
        or _as_str(author_legacy.get("screen_name"))
        or _as_str(core.get("screen_name"))
        or _as_str(raw.get("author_screen_name"))
        or _as_str(raw.get("screen_name"))
        or _as_str(raw.get("author"))
    )
    author_name = (
        _as_str(author_core.get("name"))
        or _as_str(author_legacy.get("name"))
        or _as_str(core.get("name"))
        or _as_str(raw.get("author_name"))
    )

    created_at = _as_str(legacy.get("created_at")) or _as_str(raw.get("created_at"))
    created_at_ms = _as_int(raw.get("created_at_ms"), 0) or _as_int(
        private_fields.get("created_at"), 0
    )
    if not created_at_ms and created_at:
        created_at_ms = _parse_created_at_ms(created_at)

    lang = _as_str(legacy.get("lang")) or _as_str(raw.get("lang"))
    conversation_id = (
        _as_str(legacy.get("conversation_id_str"))
        or _as_str(raw.get("conversation_id_str"))
        or _as_str(raw.get("conversation_id"))
    )
    in_reply_to_status_id = (
        _as_str(legacy.get("in_reply_to_status_id_str"))
        or _as_str(raw.get("in_reply_to_status_id"))
    )
    bookmark_folder_id = (
        _as_str(raw.get("__bookmark_folder_id"))
        or _as_str(raw.get("bookmark_folder_id"))
        or _as_str(raw.get("folder_id"))
    )
    bookmark_folder_name = (
        _as_str(raw.get("__bookmark_folder_name"))
        or _as_str(raw.get("bookmark_folder_name"))
        or _as_str(raw.get("folder_name"))
    )

    favorite_count = _as_int(legacy.get("favorite_count", raw.get("favorite_count", 0)))
    retweet_count = _as_int(legacy.get("retweet_count", raw.get("retweet_count", 0)))
    reply_count = _as_int(legacy.get("reply_count", raw.get("reply_count", 0)))
    bookmark_count = _as_int(legacy.get("bookmark_count", raw.get("bookmark_count", 0)))

    ext_entities = _as_dict(legacy.get("extended_entities"))
    entities = _as_dict(legacy.get("entities"))
    media_list = ext_entities.get("media") if isinstance(ext_entities.get("media"), list) else entities.get("media")
    has_media = 1 if (
        (isinstance(media_list, list) and len(media_list) > 0)
        or bool(raw.get("has_media"))
    ) else 0

    card_text = _extract_card_text(raw)
    alt_text = _extract_media_alt_text(raw)
    quoted_text = _extract_quoted_text(raw)
    bookmarked = (
        1
        if (
            bool(legacy.get("bookmarked"))
            or bool(raw.get("bookmarked"))
            or bool(bookmark_folder_id)
            or source == "BookmarksModule"
        )
        else 0
    )
    favorited = (
        1
        if (
            bool(legacy.get("favorited"))
            or bool(raw.get("favorited"))
            or source == "LikesModule"
        )
        else 0
    )
    bookmarked_at_ms = max(
        _as_int(raw.get("__bookmarked_at_ms", raw.get("bookmarked_at_ms", 0))),
        _as_int(raw.get("__quote_revisit_at_ms", 0)),
    )
    liked_at_ms = _as_int(raw.get("__liked_at_ms", raw.get("liked_at_ms", 0)))

    tweet_row = (
        tweet_id,
        author_id,
        author_screen_name,
        author_name,
        full_text,
        card_text,
        alt_text,
        quoted_text,
        created_at,
        created_at_ms,
        lang,
        conversation_id,
        in_reply_to_status_id,
        bookmark_folder_id,
        bookmark_folder_name,
        favorite_count,
        retweet_count,
        reply_count,
        bookmark_count,
        has_media,
        bookmarked,
        favorited,
        bookmarked_at_ms,
        liked_at_ms,
        source,
        namespace,
        _json_compact(raw),
        now_ms,
        now_ms,
    )

    author_row: Optional[Tuple[Any, ...]] = None
    if author_obj:
        author_row = _extract_user_row(author_obj, source=source, namespace=namespace, now_ms=now_ms)

    return tweet_row, author_row


def _extract_event_row(
    raw: Mapping[str, Any],
    *,
    source: str,
    now_ms: int,
    fallback_index: int,
) -> Tuple[str, Tuple[Any, ...]]:
    event_id = (
        _as_str(raw.get("event_id"))
        or _as_str(raw.get("id"))
        or f"evt-{now_ms}-{fallback_index}"
    )
    kind = _as_str(raw.get("kind")) or "raw"
    route_type = _as_str(raw.get("route_type"))
    wall_time_ms = _as_int(raw.get("wall_time_ms"), now_ms)
    return (
        event_id,
        (
            event_id,
            kind,
            route_type,
            wall_time_ms,
            source,
            _json_compact(raw),
            now_ms,
        ),
    )


class LocalIngestStore:
    """Direct WAL-mode SQLite store for opt-in zero-pairing local archiving."""

    def __init__(
        self,
        db_path: Union[str, Path],
        *,
        clock: Callable[[], int] = _now_ms,
    ) -> None:
        self.db_path = Path(db_path)
        if str(db_path) != ":memory:":
            self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._clock = clock
        self._lock = threading.RLock()
        self._connection = self._open_connection()
        self._create_schema()

    def _open_connection(self) -> sqlite3.Connection:
        connection = sqlite3.connect(
            ":memory:" if str(self.db_path) == ":memory:" else str(self.db_path),
            check_same_thread=False,
            isolation_level=None,
        )
        connection.row_factory = sqlite3.Row
        with self._lock:
            connection.execute("PRAGMA busy_timeout = 5000")
            if str(self.db_path) != ":memory:":
                connection.execute("PRAGMA journal_mode = WAL")
            else:
                connection.execute("PRAGMA journal_mode = MEMORY")
            connection.execute("PRAGMA synchronous = NORMAL")
            connection.execute("PRAGMA temp_store = MEMORY")
            connection.execute("PRAGMA cache_size = -32000")
        return connection

    def _create_schema(self) -> None:
        with self._lock:
            self._connection.executescript(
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
                CREATE INDEX IF NOT EXISTS idx_local_tweets_folder
                    ON local_tweets(bookmark_folder_id);
                CREATE INDEX IF NOT EXISTS idx_local_tweets_created
                    ON local_tweets(created_at_ms DESC);
                CREATE INDEX IF NOT EXISTS idx_local_tweets_seen
                    ON local_tweets(last_seen_ms DESC);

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

                CREATE TABLE IF NOT EXISTS local_raw_events (
                    event_id TEXT PRIMARY KEY,
                    kind TEXT NOT NULL DEFAULT '',
                    route_type TEXT NOT NULL DEFAULT '',
                    wall_time_ms INTEGER NOT NULL DEFAULT 0,
                    source TEXT NOT NULL DEFAULT '',
                    payload_json TEXT NOT NULL,
                    ingested_at_ms INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_local_raw_events_wall
                    ON local_raw_events(wall_time_ms DESC);
                """
            )
            # Idempotent column migration for existing local_tweets tables.
            existing_cols = {
                str(r["name"])
                for r in self._connection.execute("PRAGMA table_info(local_tweets)").fetchall()
            }
            migrations = [
                ("card_text", "TEXT NOT NULL DEFAULT ''"),
                ("alt_text", "TEXT NOT NULL DEFAULT ''"),
                ("ocr_text", "TEXT NOT NULL DEFAULT ''"),
                ("quoted_text", "TEXT NOT NULL DEFAULT ''"),
                ("bookmarked", "INTEGER NOT NULL DEFAULT 0"),
                ("favorited", "INTEGER NOT NULL DEFAULT 0"),
                ("bookmarked_at_ms", "INTEGER NOT NULL DEFAULT 0"),
                ("liked_at_ms", "INTEGER NOT NULL DEFAULT 0"),
            ]
            for col_name, col_def in migrations:
                if col_name not in existing_cols:
                    self._connection.execute(
                        f"ALTER TABLE local_tweets ADD COLUMN {col_name} {col_def}"
                    )
            # Ensure local_tweets_fts includes ocr_text column (upgrade existing FTS5 table if needed)
            fts_cols = {
                str(r["name"])
                for r in self._connection.execute("PRAGMA table_info(local_tweets_fts)").fetchall()
            }
            if "ocr_text" not in fts_cols:
                self._connection.executescript(
                    """
                    DROP TABLE IF EXISTS local_tweets_fts;
                    CREATE VIRTUAL TABLE local_tweets_fts USING fts5(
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
                    """
                )
            # Backfill FTS5 if tweets already exist from an earlier DB before FTS5 was enabled.
            fts_cnt = int(
                self._connection.execute("SELECT COUNT(*) FROM local_tweets_fts").fetchone()[0]
            )
            if fts_cnt == 0:
                tweet_cnt = int(
                    self._connection.execute("SELECT COUNT(*) FROM local_tweets").fetchone()[0]
                )
                if tweet_cnt > 0:
                    rows = self._connection.execute(
                        """
                        SELECT tweet_id, full_text, card_text, alt_text, ocr_text,
                               author_screen_name, author_name, bookmark_folder_name, quoted_text
                        FROM local_tweets
                        """
                    ).fetchall()
                    self._connection.executemany(
                        """
                        INSERT INTO local_tweets_fts (
                            tweet_id, body_text, card_text, alt_text, ocr_text,
                            author_screen_name, author_name, folder_name, quoted_text
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        [
                            (
                                r["tweet_id"],
                                _expand_compound_for_fts(r["full_text"]),
                                _expand_compound_for_fts(r["card_text"]),
                                r["alt_text"],
                                _expand_compound_for_fts(r["ocr_text"]),
                                r["author_screen_name"],
                                r["author_name"],
                                r["bookmark_folder_name"],
                                _expand_compound_for_fts(r["quoted_text"]),
                            )
                            for r in rows
                        ],
                    )

    def close(self) -> None:
        with self._lock:
            self._connection.close()

    def stats(self) -> Dict[str, Any]:
        with self._lock:
            tweet_row = self._connection.execute(
                "SELECT COUNT(*) AS cnt, COALESCE(MAX(last_seen_ms), 0) AS latest FROM local_tweets"
            ).fetchone()
            user_row = self._connection.execute(
                "SELECT COUNT(*) AS cnt, COALESCE(MAX(last_seen_ms), 0) AS latest FROM local_users"
            ).fetchone()
            event_row = self._connection.execute(
                "SELECT COUNT(*) AS cnt, COALESCE(MAX(ingested_at_ms), 0) AS latest FROM local_raw_events"
            ).fetchone()
        tweets = int(tweet_row["cnt"]) if tweet_row else 0
        users = int(user_row["cnt"]) if user_row else 0
        raw_events = int(event_row["cnt"]) if event_row else 0
        last_ingested_ms = max(
            int(tweet_row["latest"]) if tweet_row else 0,
            int(user_row["latest"]) if user_row else 0,
            int(event_row["latest"]) if event_row else 0,
        )
        return {
            "counts": {
                "tweets": tweets,
                "users": users,
                "raw_events": raw_events,
            },
            "last_ingested_ms": last_ingested_ms,
        }

    def ingest_batch(
        self,
        payload: Union[Mapping[str, Any], Sequence[Any]],
        *,
        default_source: str = "http",
        default_namespace: str = "default",
    ) -> Dict[str, Any]:
        now_ms = self._clock()
        source = default_source
        namespace = default_namespace
        raw_tweets: List[Mapping[str, Any]] = []
        raw_users: List[Mapping[str, Any]] = []
        raw_events: List[Mapping[str, Any]] = []
        skipped = 0

        if isinstance(payload, list):
            for item in payload:
                if isinstance(item, Mapping):
                    raw_tweets.append(item)
                else:
                    skipped += 1
        elif isinstance(payload, Mapping):
            source = _as_str(payload.get("source")) or default_source
            namespace = _as_str(payload.get("namespace")) or default_namespace
            has_collection = False
            for key in ("tweets", "items"):
                if key in payload and isinstance(payload[key], list):
                    has_collection = True
                    for item in payload[key]:
                        if isinstance(item, Mapping):
                            raw_tweets.append(item)
                        else:
                            skipped += 1
            if "users" in payload and isinstance(payload["users"], list):
                has_collection = True
                for item in payload["users"]:
                    if isinstance(item, Mapping):
                        raw_users.append(item)
                    else:
                        skipped += 1
            if "events" in payload and isinstance(payload["events"], list):
                has_collection = True
                for item in payload["events"]:
                    if isinstance(item, Mapping):
                        raw_events.append(item)
                    else:
                        skipped += 1
            if not has_collection and (
                "rest_id" in payload or "tweet_id" in payload or "id" in payload or "id_str" in payload
            ):
                raw_tweets.append(payload)
        else:
            raise ValueError("ingest payload must be a JSON object or array")

        tweet_rows: List[Tuple[Any, ...]] = []
        quote_revisit_bumps: Dict[str, int] = {}
        user_rows_by_id: Dict[str, Tuple[Any, ...]] = {}
        event_rows: List[Tuple[Any, ...]] = []
        accepted_event_ids: List[str] = []

        for item in raw_tweets:
            tweet_row, embedded_author = _extract_tweet_and_author(
                item, source=source, namespace=namespace, now_ms=now_ms
            )
            if tweet_row is None:
                skipped += 1
                continue
            tweet_rows.append(tweet_row)
            if embedded_author is not None:
                user_rows_by_id[str(embedded_author[0])] = embedded_author
            if int(tweet_row[20]) == 1:
                raw_legacy = _as_dict(item.get("legacy"))
                qsr_res = _as_dict(_as_dict(item.get("quoted_status_result")).get("result"))
                if qsr_res.get("__typename") == "TweetWithVisibilityResults":
                    qsr_res = _as_dict(qsr_res.get("tweet"))
                quoted_id = (
                    _as_str(qsr_res.get("rest_id"))
                    or _as_str(raw_legacy.get("quoted_status_id_str"))
                    or _as_str(item.get("quoted_status_id_str"))
                )
                if quoted_id and quoted_id != str(tweet_row[0]):
                    bump_ms = max(int(tweet_row[22]) or 0, now_ms)
                    if bump_ms > quote_revisit_bumps.get(quoted_id, 0):
                        quote_revisit_bumps[quoted_id] = bump_ms

        for item in raw_users:
            user_row = _extract_user_row(item, source=source, namespace=namespace, now_ms=now_ms)
            if user_row is None:
                skipped += 1
                continue
            user_rows_by_id[str(user_row[0])] = user_row

        for idx, item in enumerate(raw_events):
            event_id, event_row = _extract_event_row(
                item, source=source, now_ms=now_ms, fallback_index=idx
            )
            accepted_event_ids.append(event_id)
            event_rows.append(event_row)

        user_rows = list(user_rows_by_id.values())
        inserted_tweets = 0
        updated_tweets = 0

        with self._lock:
            self._connection.execute("BEGIN IMMEDIATE")
            try:
                if tweet_rows:
                    unique_tweet_ids = list({str(row[0]) for row in tweet_rows})
                    existing_ids = set()
                    for chunk_start in range(0, len(unique_tweet_ids), 500):
                        chunk = unique_tweet_ids[chunk_start : chunk_start + 500]
                        placeholders = ",".join("?" for _ in chunk)
                        rows = self._connection.execute(
                            f"SELECT tweet_id FROM local_tweets WHERE tweet_id IN ({placeholders})",
                            chunk,
                        ).fetchall()
                        for r in rows:
                            existing_ids.add(str(r[0]))
                    inserted_tweets = len(unique_tweet_ids) - len(existing_ids)
                    updated_tweets = len(existing_ids)

                    self._connection.executemany(
                        """
                        INSERT INTO local_tweets (
                            tweet_id, author_id, author_screen_name, author_name, full_text,
                            card_text, alt_text, quoted_text,
                            created_at, created_at_ms, lang, conversation_id, in_reply_to_status_id,
                            bookmark_folder_id, bookmark_folder_name, favorite_count, retweet_count,
                            reply_count, bookmark_count, has_media, bookmarked, favorited,
                            bookmarked_at_ms, liked_at_ms, source, namespace, raw_json,
                            first_seen_ms, last_seen_ms
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(tweet_id) DO UPDATE SET
                            author_id = CASE WHEN excluded.author_id != '' THEN excluded.author_id ELSE local_tweets.author_id END,
                            author_screen_name = CASE WHEN excluded.author_screen_name != '' THEN excluded.author_screen_name ELSE local_tweets.author_screen_name END,
                            author_name = CASE WHEN excluded.author_name != '' THEN excluded.author_name ELSE local_tweets.author_name END,
                            full_text = CASE WHEN length(excluded.full_text) >= length(local_tweets.full_text) AND excluded.full_text != '' THEN excluded.full_text ELSE local_tweets.full_text END,
                            card_text = CASE WHEN excluded.card_text != '' THEN excluded.card_text ELSE local_tweets.card_text END,
                            alt_text = CASE WHEN excluded.alt_text != '' THEN excluded.alt_text ELSE local_tweets.alt_text END,
                            quoted_text = CASE WHEN excluded.quoted_text != '' THEN excluded.quoted_text ELSE local_tweets.quoted_text END,
                            created_at = CASE WHEN excluded.created_at != '' THEN excluded.created_at ELSE local_tweets.created_at END,
                            created_at_ms = CASE WHEN excluded.created_at_ms > 0 THEN excluded.created_at_ms ELSE local_tweets.created_at_ms END,
                            lang = CASE WHEN excluded.lang != '' THEN excluded.lang ELSE local_tweets.lang END,
                            conversation_id = CASE WHEN excluded.conversation_id != '' THEN excluded.conversation_id ELSE local_tweets.conversation_id END,
                            in_reply_to_status_id = CASE WHEN excluded.in_reply_to_status_id != '' THEN excluded.in_reply_to_status_id ELSE local_tweets.in_reply_to_status_id END,
                            bookmark_folder_id = CASE WHEN excluded.bookmark_folder_id != '' THEN excluded.bookmark_folder_id ELSE local_tweets.bookmark_folder_id END,
                            bookmark_folder_name = CASE WHEN excluded.bookmark_folder_name != '' THEN excluded.bookmark_folder_name ELSE local_tweets.bookmark_folder_name END,
                            favorite_count = MAX(local_tweets.favorite_count, excluded.favorite_count),
                            retweet_count = MAX(local_tweets.retweet_count, excluded.retweet_count),
                            reply_count = MAX(local_tweets.reply_count, excluded.reply_count),
                            bookmark_count = MAX(local_tweets.bookmark_count, excluded.bookmark_count),
                            has_media = MAX(local_tweets.has_media, excluded.has_media),
                            bookmarked = MAX(local_tweets.bookmarked, excluded.bookmarked),
                            favorited = MAX(local_tweets.favorited, excluded.favorited),
                            bookmarked_at_ms = MAX(local_tweets.bookmarked_at_ms, excluded.bookmarked_at_ms),
                            liked_at_ms = MAX(local_tweets.liked_at_ms, excluded.liked_at_ms),
                            source = CASE WHEN excluded.source != '' THEN excluded.source ELSE local_tweets.source END,
                            namespace = CASE WHEN excluded.namespace != '' THEN excluded.namespace ELSE local_tweets.namespace END,
                            raw_json = CASE WHEN excluded.raw_json LIKE '%"source":"dom-snapshot"%' AND local_tweets.raw_json NOT LIKE '%"source":"dom-snapshot"%' THEN local_tweets.raw_json ELSE excluded.raw_json END,
                            last_seen_ms = MAX(local_tweets.last_seen_ms, excluded.last_seen_ms)
                        """,
                        tweet_rows,
                    )

                    # Keep disk-backed FTS5 index synced incrementally for affected tweet IDs.
                    if existing_ids:
                        existing_list = list(existing_ids)
                        for chunk_start in range(0, len(existing_list), 500):
                            chunk = existing_list[chunk_start : chunk_start + 500]
                            placeholders = ",".join("?" for _ in chunk)
                            self._connection.execute(
                                f"DELETE FROM local_tweets_fts WHERE tweet_id IN ({placeholders})",
                                chunk,
                            )
                    fts_insert_rows: List[Tuple[Any, ...]] = []
                    for chunk_start in range(0, len(unique_tweet_ids), 500):
                        chunk = unique_tweet_ids[chunk_start : chunk_start + 500]
                        placeholders = ",".join("?" for _ in chunk)
                        merged_rows = self._connection.execute(
                            f"""
                            SELECT tweet_id, full_text, card_text, alt_text, ocr_text,
                                   author_screen_name, author_name, bookmark_folder_name, quoted_text
                            FROM local_tweets
                            WHERE tweet_id IN ({placeholders})
                            """,
                            chunk,
                        ).fetchall()
                        for r in merged_rows:
                            fts_insert_rows.append(
                                (
                                    r["tweet_id"],
                                    _expand_compound_for_fts(r["full_text"]),
                                    _expand_compound_for_fts(r["card_text"]),
                                    r["alt_text"],
                                    _expand_compound_for_fts(r["ocr_text"]),
                                    r["author_screen_name"],
                                    r["author_name"],
                                    r["bookmark_folder_name"],
                                    _expand_compound_for_fts(r["quoted_text"]),
                                )
                            )
                    if fts_insert_rows:
                        self._connection.executemany(
                            """
                            INSERT INTO local_tweets_fts (
                                tweet_id, body_text, card_text, alt_text, ocr_text,
                                author_screen_name, author_name, folder_name, quoted_text
                            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                            """,
                            fts_insert_rows,
                        )

                if quote_revisit_bumps:
                    self._connection.executemany(
                        """
                        UPDATE local_tweets
                        SET bookmarked_at_ms = MAX(bookmarked_at_ms, ?),
                            last_seen_ms = MAX(last_seen_ms, ?)
                        WHERE tweet_id = ? AND bookmarked = 1
                        """,
                        [(ts, ts, qid) for qid, ts in quote_revisit_bumps.items()],
                    )

                if user_rows:
                    self._connection.executemany(
                        """
                        INSERT INTO local_users (
                            user_id, screen_name, name, description, followers_count,
                            following_count, verified, blue_verified, source, namespace,
                            raw_json, first_seen_ms, last_seen_ms
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(user_id) DO UPDATE SET
                            screen_name = CASE WHEN excluded.screen_name != '' THEN excluded.screen_name ELSE local_users.screen_name END,
                            name = CASE WHEN excluded.name != '' THEN excluded.name ELSE local_users.name END,
                            description = CASE WHEN excluded.description != '' THEN excluded.description ELSE local_users.description END,
                            followers_count = MAX(local_users.followers_count, excluded.followers_count),
                            following_count = MAX(local_users.following_count, excluded.following_count),
                            verified = MAX(local_users.verified, excluded.verified),
                            blue_verified = MAX(local_users.blue_verified, excluded.blue_verified),
                            source = CASE WHEN excluded.source != '' THEN excluded.source ELSE local_users.source END,
                            namespace = CASE WHEN excluded.namespace != '' THEN excluded.namespace ELSE local_users.namespace END,
                            raw_json = excluded.raw_json,
                            last_seen_ms = MAX(local_users.last_seen_ms, excluded.last_seen_ms)
                        """,
                        user_rows,
                    )

                if event_rows:
                    self._connection.executemany(
                        """
                        INSERT INTO local_raw_events (
                            event_id, kind, route_type, wall_time_ms, source, payload_json, ingested_at_ms
                        ) VALUES (?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(event_id) DO UPDATE SET
                            payload_json = excluded.payload_json,
                            ingested_at_ms = excluded.ingested_at_ms
                        """,
                        event_rows,
                    )

                self._connection.execute("COMMIT")
            except Exception:
                if self._connection.in_transaction:
                    self._connection.execute("ROLLBACK")
                raise

        summary = self.stats()
        return {
            "ok": True,
            "accepted_tweets": len(tweet_rows),
            "inserted_tweets": inserted_tweets,
            "updated_tweets": updated_tweets,
            "accepted_users": len(user_rows),
            "accepted_events": len(event_rows),
            "accepted_ids": accepted_event_ids,
            "skipped": skipped,
            "totals": summary["counts"],
            "last_ingested_ms": summary["last_ingested_ms"],
        }

    def search(
        self,
        query: str,
        *,
        limit: int = 50,
        folder: str = "",
        author: str = "",
    ) -> Dict[str, Any]:
        """Instant disk-backed SQLite FTS5 BM25F + recency + personal-intent search."""
        started = time.perf_counter()
        raw_query = (query or "").strip()
        clamped_limit = max(1, min(200, int(limit or 50)))
        folder_filter = (folder or "").strip()
        author_filter = (author or "").strip().lstrip("@").lower()

        if not raw_query:
            return {
                "ok": True,
                "query": "",
                "total_matches": 0,
                "elapsed_ms": round((time.perf_counter() - started) * 1000.0, 2),
                "results": [],
            }

        fts_terms: List[str] = []
        for match in _FTS_TOKEN_RE.finditer(raw_query):
            phrase, word = match.group(1), match.group(2)
            if phrase:
                safe_phrase = phrase.replace('"', "").strip()
                if safe_phrase:
                    fts_terms.append(f'"{safe_phrase}"')
            elif word:
                fts_terms.append(word.lower())

        if not fts_terms:
            return {
                "ok": True,
                "query": raw_query,
                "total_matches": 0,
                "elapsed_ms": round((time.perf_counter() - started) * 1000.0, 2),
                "results": [],
            }

        where_clauses = ["local_tweets_fts MATCH ?"]
        filter_params: List[Any] = []
        if folder_filter:
            if folder_filter.isdigit():
                where_clauses.append("t.bookmark_folder_id = ?")
                filter_params.append(folder_filter)
            else:
                where_clauses.append("LOWER(t.bookmark_folder_name) LIKE ?")
                filter_params.append(f"%{folder_filter.lower()}%")
        if author_filter:
            where_clauses.append("LOWER(t.author_screen_name) = ?")
            filter_params.append(author_filter)
        where_sql = " AND ".join(where_clauses)

        def run_fts(match_expr: str) -> List[sqlite3.Row]:
            sql = f"""
                SELECT
                    t.tweet_id,
                    t.author_id,
                    t.author_screen_name,
                    t.author_name,
                    t.full_text,
                    t.card_text,
                    t.alt_text,
                    t.ocr_text,
                    t.created_at_ms,
                    t.bookmark_folder_id,
                    t.bookmark_folder_name,
                    t.bookmarked,
                    t.favorited,
                    t.bookmarked_at_ms,
                    t.liked_at_ms,
                    t.last_seen_ms,
                    bm25(local_tweets_fts, 0.0, 1.35, 1.25, 1.15, 1.15, 1.65, 1.15, 0.90, 0.35) AS raw_bm25,
                    snippet(local_tweets_fts, 1, '<mark>', '</mark>', '...', 24) AS snippet
                FROM local_tweets_fts
                JOIN local_tweets t ON t.tweet_id = local_tweets_fts.tweet_id
                WHERE {where_sql}
                ORDER BY raw_bm25 ASC
                LIMIT ?
            """
            # Fetch a wider top window so recency + personal intent re-ranking is exact.
            fetch_limit = min(500, max(clamped_limit * 4, 100))
            return self._connection.execute(
                sql, [match_expr, *filter_params, fetch_limit]
            ).fetchall()

        and_expr = " AND ".join(fts_terms)
        with self._lock:
            rows = run_fts(and_expr)
            mode = "and"
            if len(rows) < min(clamped_limit, 10) and len(fts_terms) >= 2:
                or_rows = run_fts(" OR ".join(fts_terms))
                if len(or_rows) > len(rows):
                    seen_ids = {str(r["tweet_id"]) for r in rows}
                    rows = list(rows) + [r for r in or_rows if str(r["tweet_id"]) not in seen_ids]
                    mode = "and+or_fallback"

        now_ms = self._clock()
        scored: List[Tuple[float, Dict[str, Any]]] = []
        for r in rows:
            # SQLite bm25() returns negative scores (more negative = better match)
            base_bm25 = max(0.01, -float(r["raw_bm25"]))
            activity_ms = max(
                int(r["bookmarked_at_ms"] or 0),
                int(r["liked_at_ms"] or 0),
                int(r["last_seen_ms"] or 0),
                int(r["created_at_ms"] or 0),
            )
            cache_age_days = max(0.0, (now_ms - activity_ms) / 86_400_000.0) if activity_ms > 0 else 3650.0
            post_ms = int(r["created_at_ms"] or 0)
            post_age_days = max(0.0, (now_ms - post_ms) / 86_400_000.0) if post_ms > 0 else 3650.0
            recency_sig = 0.75 / (1.0 + cache_age_days / 14.0) + 0.25 / (1.0 + post_age_days / 90.0)
            recency_mult = 1.0 + 0.22 * recency_sig
            if r["bookmark_folder_id"]:
                intent_mult = 1.14
            elif r["bookmarked"]:
                intent_mult = 1.10
            elif r["favorited"]:
                intent_mult = 1.06
            else:
                intent_mult = 1.0
            final_score = base_bm25 * recency_mult * intent_mult
            scored.append(
                (
                    final_score,
                    {
                        "tweet_id": str(r["tweet_id"]),
                        "author_screen_name": str(r["author_screen_name"]),
                        "author_name": str(r["author_name"]),
                        "full_text": str(r["full_text"]),
                        "card_text": str(r["card_text"]),
                        "alt_text": str(r["alt_text"]),
                        "ocr_text": str(r["ocr_text"]),
                        "snippet": str(r["snippet"] or ""),
                        "bookmark_folder_id": str(r["bookmark_folder_id"]),
                        "bookmark_folder_name": str(r["bookmark_folder_name"]),
                        "bookmarked": bool(r["bookmarked"]),
                        "favorited": bool(r["favorited"]),
                        "created_at_ms": post_ms,
                        "activity_at_ms": activity_ms,
                        "score": round(final_score, 4),
                    },
                )
            )

        scored.sort(key=lambda pair: pair[0], reverse=True)
        top_results = [item for _, item in scored[:clamped_limit]]
        return {
            "ok": True,
            "query": raw_query,
            "mode": mode,
            "total_matches": len(scored),
            "elapsed_ms": round((time.perf_counter() - started) * 1000.0, 2),
            "results": top_results,
        }

    def update_tweet_card_text(self, tweet_id: str, card_text: str) -> bool:
        """Persist enriched external link title/description (`card_text`) and refresh FTS5."""
        tid = _as_str(tweet_id)
        cleaned = (card_text or "").strip()
        if not tid or not cleaned:
            return False
        with self._lock:
            row = self._connection.execute(
                """
                SELECT tweet_id, full_text, alt_text, ocr_text,
                       author_screen_name, author_name, bookmark_folder_name, quoted_text
                FROM local_tweets
                WHERE tweet_id = ?
                """,
                (tid,),
            ).fetchone()
            if row is None:
                return False
            self._connection.execute("BEGIN IMMEDIATE")
            try:
                self._connection.execute(
                    "UPDATE local_tweets SET card_text = ? WHERE tweet_id = ?",
                    (cleaned, tid),
                )
                self._connection.execute(
                    "DELETE FROM local_tweets_fts WHERE tweet_id = ?",
                    (tid,),
                )
                self._connection.execute(
                    """
                    INSERT INTO local_tweets_fts (
                        tweet_id, body_text, card_text, alt_text, ocr_text,
                        author_screen_name, author_name, folder_name, quoted_text
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        tid,
                        _expand_compound_for_fts(row["full_text"]),
                        _expand_compound_for_fts(cleaned),
                        row["alt_text"],
                        _expand_compound_for_fts(row["ocr_text"]),
                        row["author_screen_name"],
                        row["author_name"],
                        row["bookmark_folder_name"],
                        _expand_compound_for_fts(row["quoted_text"]),
                    ),
                )
                self._connection.execute("COMMIT")
                return True
            except Exception:
                if self._connection.in_transaction:
                    self._connection.execute("ROLLBACK")
                raise

    def list_tweets_missing_card_text(
        self,
        *,
        limit: int = 50,
        bookmarked_only: bool = True,
    ) -> List[Tuple[str, str]]:
        where = "card_text = ''"
        if bookmarked_only:
            where += " AND (bookmarked = 1 OR bookmark_folder_id != '')"
        with self._lock:
            rows = self._connection.execute(
                f"""
                SELECT tweet_id, raw_json
                FROM local_tweets
                WHERE {where}
                ORDER BY last_seen_ms DESC
                LIMIT ?
                """,
                (max(1, min(500, int(limit or 50))),),
            ).fetchall()
        return [(str(r["tweet_id"]), str(r["raw_json"])) for r in rows]

    def list_bookmarked_media_missing_ocr(self, *, limit: int = 50) -> List[Tuple[str, str]]:
        with self._lock:
            rows = self._connection.execute(
                """
                SELECT tweet_id, raw_json
                FROM local_tweets
                WHERE (bookmarked = 1 OR bookmark_folder_id != '')
                  AND has_media = 1
                  AND ocr_text = ''
                ORDER BY last_seen_ms DESC
                LIMIT ?
                """,
                (max(1, min(500, int(limit or 50))),),
            ).fetchall()
        return [(str(r["tweet_id"]), str(r["raw_json"])) for r in rows]

    def update_tweet_ocr(self, tweet_id: str, ocr_text: str) -> bool:
        """Persist extracted OCR text for a tweet and refresh its FTS5 index row."""
        tid = _as_str(tweet_id)
        cleaned = (ocr_text or "").strip()
        if not tid or not cleaned:
            return False
        with self._lock:
            row = self._connection.execute(
                """
                SELECT tweet_id, full_text, card_text, alt_text,
                       author_screen_name, author_name, bookmark_folder_name, quoted_text
                FROM local_tweets
                WHERE tweet_id = ?
                """,
                (tid,),
            ).fetchone()
            if row is None:
                return False
            self._connection.execute("BEGIN IMMEDIATE")
            try:
                self._connection.execute(
                    "UPDATE local_tweets SET ocr_text = ? WHERE tweet_id = ?",
                    (cleaned, tid),
                )
                self._connection.execute(
                    "DELETE FROM local_tweets_fts WHERE tweet_id = ?",
                    (tid,),
                )
                self._connection.execute(
                    """
                    INSERT INTO local_tweets_fts (
                        tweet_id, body_text, card_text, alt_text, ocr_text,
                        author_screen_name, author_name, folder_name, quoted_text
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        tid,
                        _expand_compound_for_fts(row["full_text"]),
                        _expand_compound_for_fts(row["card_text"]),
                        row["alt_text"],
                        _expand_compound_for_fts(cleaned),
                        row["author_screen_name"],
                        row["author_name"],
                        row["bookmark_folder_name"],
                        _expand_compound_for_fts(row["quoted_text"]),
                    ),
                )
                self._connection.execute("COMMIT")
                return True
            except Exception:
                if self._connection.in_transaction:
                    self._connection.execute("ROLLBACK")
                raise

    def autocomplete(self, query: str, *, limit: int = 10) -> Dict[str, Any]:
        """Instant SQLite-backed operator, author, and bookmark folder autocomplete."""
        started = time.perf_counter()
        raw = str(query or "")
        clamped_limit = max(1, min(25, int(limit or 10)))
        parts = raw.rsplit(" ", 1)
        token = parts[-1] if parts else ""
        replace_start = len(raw) - len(token)
        replace_end = len(raw)
        lower = token.lower()

        suggestions: List[Dict[str, Any]] = []
        with self._lock:
            if lower.startswith("@") or lower.startswith("from:") or lower.startswith("to:") or lower.startswith("mention:"):
                prefix = "@" if lower.startswith("@") else lower.split(":", 1)[0] + ":"
                partial = lower[len(prefix) :]
                now_ms = self._clock()
                rows = self._connection.execute(
                    """
                    SELECT author_screen_name AS handle,
                           MAX(author_name) AS display_name,
                           COUNT(*) AS cnt,
                           MAX(MAX(bookmarked_at_ms, liked_at_ms, last_seen_ms, created_at_ms)) AS latest_ms,
                           SUM(CASE WHEN bookmarked = 1 THEN 2 ELSE 0 END + CASE WHEN favorited = 1 THEN 1 ELSE 0 END) AS affinity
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
                        (affinity + (10.0 / (1.0 + MAX(0.0, (? - latest_ms) / 1814400000.0)))) DESC,
                        cnt DESC
                    LIMIT ?
                    """,
                    (
                        f"%{partial}%",
                        f"%{partial}%",
                        partial,
                        partial,
                        f"{partial}%",
                        f"{partial}%",
                        now_ms,
                        clamped_limit,
                    ),
                ).fetchall()
                for r in rows:
                    handle = str(r["handle"])
                    display_name = str(r["display_name"] or "").strip()
                    cnt = int(r["cnt"])
                    desc = (
                        f"{display_name} · {cnt} tweets"
                        if display_name and display_name.lower() != handle.lower()
                        else f"{cnt} tweets"
                    )
                    suggestions.append(
                        {
                            "kind": "author",
                            "label": f"{prefix}{handle}",
                            "insertText": f"{prefix}{handle} ",
                            "replaceStart": replace_start,
                            "replaceEnd": replace_end,
                            "description": desc,
                            "count": cnt,
                        }
                    )
            elif lower.startswith("folder:") or lower.startswith("bookmark_folder:"):
                prefix = "folder:" if lower.startswith("folder:") else "bookmark_folder:"
                partial = lower[len(prefix) :].strip('"')
                rows = self._connection.execute(
                    """
                    SELECT bookmark_folder_name AS fname, COUNT(*) AS cnt
                    FROM local_tweets
                    WHERE bookmark_folder_name != '' AND LOWER(bookmark_folder_name) LIKE ?
                    GROUP BY bookmark_folder_name
                    ORDER BY cnt DESC
                    LIMIT ?
                    """,
                    (f"%{partial}%", clamped_limit),
                ).fetchall()
                for r in rows:
                    fname = str(r["fname"])
                    quoted = f'"{fname}"' if " " in fname else fname
                    suggestions.append(
                        {
                            "kind": "folder",
                            "label": f"{prefix}{quoted}",
                            "insertText": f"{prefix}{quoted} ",
                            "replaceStart": replace_start,
                            "replaceEnd": replace_end,
                            "description": f"{int(r['cnt'])} bookmarks",
                            "count": int(r["cnt"]),
                        }
                    )
            else:
                ops = [
                    ("from:", "Tweets by author handle"),
                    ("folder:", "Tweets in bookmark folder"),
                    ("is:bookmarked", "Bookmarked or foldered tweets"),
                    ("has:media", "Tweets with attached media"),
                    ("domain:", "Tweets linking to domain"),
                    ("since:", "Tweets on/after YYYY-MM-DD"),
                ]
                for op_key, desc in ops:
                    if not lower or op_key.startswith(lower):
                        suggestions.append(
                            {
                                "kind": "operator",
                                "label": op_key,
                                "insertText": op_key if op_key.endswith(":") else f"{op_key} ",
                                "replaceStart": replace_start,
                                "replaceEnd": replace_end,
                                "description": desc,
                            }
                        )
                        if len(suggestions) >= clamped_limit:
                            break

        return {
            "ok": True,
            "query": raw,
            "elapsed_ms": round((time.perf_counter() - started) * 1000.0, 2),
            "suggestions": suggestions[:clamped_limit],
        }


__all__ = ["LocalIngestStore"]
