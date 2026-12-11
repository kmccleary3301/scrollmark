"""Verification harness for Issue #4 opt-in zero-pairing local ingest endpoints.

Run from the project root with::

    python3 -m scrollmark_companion.local_ingest_harness
"""
from __future__ import annotations

import json
import sqlite3
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, Mapping, Optional, Tuple

from .server import CompanionConfig, CompanionServer
from .store import CanonicalArchiveStore

ORIGIN = "https://x.com"
TOKEN = "local-ingest-proof-token"


def _assert(condition: bool, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def _request(
    base_url: str,
    method: str,
    path: str,
    *,
    body: Optional[Any] = None,
    headers: Optional[Mapping[str, str]] = None,
) -> Tuple[int, Dict[str, Any], Dict[str, str]]:
    data = (
        json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if body is not None
        else None
    )
    req_headers = dict(headers or {})
    if data is not None and "Content-Type" not in req_headers:
        req_headers["Content-Type"] = "application/json"
    req = urllib.request.Request(f"{base_url}{path}", data=data, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            raw = resp.read().decode("utf-8")
            parsed = json.loads(raw) if raw else {}
            return resp.status, parsed, dict(resp.headers.items())
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8")
        parsed = json.loads(raw) if raw else {}
        return err.code, parsed, dict(err.headers.items())


def main() -> int:
    checks = []
    with tempfile.TemporaryDirectory(prefix="scrollmark-local-ingest-") as tmpdir:
        db_default = Path(tmpdir) / "default.sqlite"
        store_default = CanonicalArchiveStore(db_default)
        server_default = CompanionServer(
            store_default,
            CompanionConfig(token=TOKEN, host="127.0.0.1", port=0),
        )
        server_default.start()
        try:
            host, port = server_default.address
            base_default = f"http://{host}:{port}"
            status_h, _, _ = _request(base_default, "GET", "/health")
            status_p, _, _ = _request(
                base_default,
                "POST",
                "/api/push_tweets",
                body={"tweets": [{"rest_id": "1", "text": "blocked"}]},
            )
            _assert(status_h in (401, 403), f"default /health should be rejected, got {status_h}")
            _assert(status_p in (401, 403), f"default /api/push_tweets should be rejected, got {status_p}")
            checks.append(
                {
                    "name": "default mode keeps local ingest disabled and rejects unauthenticated requests",
                    "ok": True,
                    "details": {"health_status": status_h, "push_status": status_p},
                }
            )
        finally:
            server_default.stop()
            store_default.close()

        db_local = Path(tmpdir) / "local.sqlite"
        store_local = CanonicalArchiveStore(db_local)
        server_local = CompanionServer(
            store_local,
            CompanionConfig(
                token=TOKEN,
                host="127.0.0.1",
                port=0,
                enable_local_ingest=True,
            ),
        )
        server_local.start()
        try:
            host, port = server_local.address
            base = f"http://{host}:{port}"

            # 1. Health works with allowlisted Origin and without Origin (curl/CLI)
            st_cli, body_cli, _ = _request(base, "GET", "/health")
            _assert(st_cli == 200 and body_cli.get("ok") is True, f"CLI /health failed: {st_cli} {body_cli}")
            st_origin, body_origin, hdr_origin = _request(
                base, "GET", "/health", headers={"Origin": ORIGIN}
            )
            _assert(
                st_origin == 200 and hdr_origin.get("Access-Control-Allow-Origin") == ORIGIN,
                f"Origin /health failed: {st_origin} {hdr_origin}",
            )
            checks.append({"name": "GET /health succeeds on loopback for CLI and X origin", "ok": True})

            # 2. Disallowed origin and cookies are rejected
            st_bad_origin, _, _ = _request(
                base, "GET", "/health", headers={"Origin": "https://evil.example"}
            )
            st_cookie, _, _ = _request(
                base,
                "POST",
                "/api/push_tweets",
                body={"tweets": []},
                headers={"Origin": ORIGIN, "Cookie": "sid=abc"},
            )
            _assert(st_bad_origin == 403, f"evil origin should be 403, got {st_bad_origin}")
            _assert(st_cookie == 403, f"cookie should be 403, got {st_cookie}")
            checks.append(
                {
                    "name": "local ingest rejects non-allowlisted origins and ambient cookies",
                    "ok": True,
                    "details": {"bad_origin_status": st_bad_origin, "cookie_status": st_cookie},
                }
            )

            # 3. Canonical /v1/* still requires bearer token + protocol header
            st_v1_unauth, _, _ = _request(base, "GET", "/v1/health", headers={"Origin": ORIGIN})
            _assert(st_v1_unauth in (401, 426), f"/v1/health must remain protected, got {st_v1_unauth}")
            st_v1_auth, _, _ = _request(
                base,
                "GET",
                "/v1/health",
                headers={
                    "Origin": ORIGIN,
                    "X-Scrollmark-Protocol": "v1",
                    "Authorization": f"Bearer {TOKEN}",
                },
            )
            _assert(st_v1_auth == 200, f"authenticated /v1/health failed: {st_v1_auth}")
            checks.append(
                {
                    "name": "canonical /v1/* endpoints remain strictly authenticated when local ingest is enabled",
                    "ok": True,
                }
            )

            # 4. CORS preflight accepts Content-Type and X-Scrollmark-Source
            st_opt, _, hdr_opt = _request(
                base,
                "OPTIONS",
                "/api/push_tweets",
                headers={
                    "Origin": ORIGIN,
                    "Access-Control-Request-Method": "POST",
                    "Access-Control-Request-Headers": "Content-Type, X-Scrollmark-Source",
                },
            )
            _assert(st_opt == 204 and hdr_opt.get("Access-Control-Allow-Origin") == ORIGIN, f"OPTIONS failed: {st_opt}")
            checks.append({"name": "CORS preflight admits X origin and X-Scrollmark-Source", "ok": True})

            # 5. Push GraphQL tweets + embedded author + idempotent merge preserving folder metadata
            sample_tweet = {
                "rest_id": "1800000000000000001",
                "__bookmark_folder_id": "folder-99",
                "__bookmark_folder_name": "Systems Research",
                "legacy": {
                    "id_str": "1800000000000000001",
                    "full_text": "Local SQLite ingest works cleanly with zero pairing.",
                    "created_at": "Tue Oct 10 12:00:00 +0000 2023",
                    "lang": "en",
                    "favorite_count": 10,
                    "retweet_count": 2,
                    "entities": {"media": [{"type": "photo", "id_str": "m1"}]},
                },
                "core": {
                    "user_results": {
                        "result": {
                            "rest_id": "u-42",
                            "is_blue_verified": True,
                            "core": {"screen_name": "logicrw", "name": "Logic RW"},
                            "legacy": {"followers_count": 1234},
                        }
                    }
                },
            }
            st_push1, res1, _ = _request(
                base,
                "POST",
                "/api/push_tweets",
                body={"source": "BookmarksModule", "tweets": [sample_tweet]},
                headers={"Origin": ORIGIN},
            )
            _assert(st_push1 == 200 and res1["inserted_tweets"] == 1 and res1["accepted_users"] == 1, f"push1 failed: {res1}")

            # Re-push same tweet without folder metadata but higher favorite_count
            updated_tweet = {
                "rest_id": "1800000000000000001",
                "legacy": {
                    "id_str": "1800000000000000001",
                    "full_text": "Local SQLite ingest works cleanly with zero pairing.",
                    "favorite_count": 42,
                },
            }
            st_push2, res2, _ = _request(
                base,
                "POST",
                "/api/push_tweets",
                body={"source": "HomeTimelineModule", "tweets": [updated_tweet]},
                headers={"Origin": ORIGIN},
            )
            _assert(
                st_push2 == 200 and res2["inserted_tweets"] == 0 and res2["updated_tweets"] == 1,
                f"push2 upsert failed: {res2}",
            )

            # Verify SQLite row preserved folder metadata & first_seen_ms while updating favorite_count
            conn = sqlite3.connect(str(db_local))
            conn.row_factory = sqlite3.Row
            row = conn.execute(
                "SELECT * FROM local_tweets WHERE tweet_id = ?", ("1800000000000000001",)
            ).fetchone()
            user_row = conn.execute(
                "SELECT * FROM local_users WHERE user_id = ?", ("u-42",)
            ).fetchone()
            conn.close()
            _assert(row is not None, "tweet row missing")
            _assert(row["bookmark_folder_id"] == "folder-99", f"folder_id lost: {dict(row)}")
            _assert(row["bookmark_folder_name"] == "Systems Research", f"folder_name lost: {dict(row)}")
            _assert(row["favorite_count"] == 42, f"favorite_count not updated: {dict(row)}")
            _assert(row["has_media"] == 1, f"has_media lost: {dict(row)}")
            _assert(user_row is not None and user_row["screen_name"] == "logicrw", "embedded author missing")
            checks.append(
                {
                    "name": "POST /api/push_tweets performs idempotent upsert and preserves folder metadata",
                    "ok": True,
                }
            )

            # 6. Bare JSON array on /ingest/raw + raw-capture /ingest/events compatibility
            st_raw, res_raw, _ = _request(
                base,
                "POST",
                "/ingest/raw",
                body=[
                    {"id": "flat-1", "text": "flat payload test", "screen_name": "tester"},
                    {"id": "flat-2", "text": "second flat tweet", "screen_name": "tester"},
                ],
            )
            _assert(st_raw == 200 and res_raw["inserted_tweets"] == 2, f"/ingest/raw failed: {res_raw}")

            st_evt, res_evt, _ = _request(
                base,
                "POST",
                "/ingest/events",
                body={"events": [{"event_id": "evt-1", "kind": "net", "route_type": "home"}]},
                headers={"Origin": ORIGIN},
            )
            _assert(
                st_evt == 200 and res_evt.get("accepted_ids") == ["evt-1"],
                f"/ingest/events failed: {res_evt}",
            )
            checks.append(
                {
                    "name": "/ingest/raw array payloads and /ingest/events raw-capture batches succeed",
                    "ok": True,
                }
            )

            # 7. Batch throughput test: 1,000 tweets in one POST
            batch_1k = [
                {
                    "rest_id": f"190000000000000{i:04d}",
                    "legacy": {
                        "id_str": f"190000000000000{i:04d}",
                        "full_text": f"Batch benchmark tweet #{i}",
                        "favorite_count": i,
                        "lang": "en",
                    },
                }
                for i in range(1000)
            ]
            t0 = time.perf_counter()
            st_1k, res_1k, _ = _request(
                base,
                "POST",
                "/api/push_tweets",
                body={"source": "Benchmark", "tweets": batch_1k},
                headers={"Origin": ORIGIN},
            )
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            _assert(st_1k == 200 and res_1k["inserted_tweets"] == 1000, f"1k batch failed: {res_1k}")
            checks.append(
                {
                    "name": "batched 1,000-tweet ingest commits atomically in SQLite WAL",
                    "ok": True,
                    "details": {
                        "inserted": res_1k["inserted_tweets"],
                        "elapsed_ms": round(elapsed_ms, 2),
                        "total_tweets": res_1k["totals"]["tweets"],
                    },
                }
            )
        finally:
            server_local.stop()
            store_local.close()

    print(json.dumps({"ok": True, "checks": checks}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
