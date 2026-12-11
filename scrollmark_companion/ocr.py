"""Zero-LLM cross-platform local OCR helper for Scrollmark Companion.

Automatically picks the best native/local OCR backend on the host OS without
breaking or requiring external installs on Windows, Linux, or macOS:

1. **macOS**: Native Apple Vision Framework (``VNRecognizeTextRequest`` via PyObjC
   or a self-compiled cached Swift helper running on the Apple Neural Engine).
2. **Windows**: Native Windows 10/11 ``Windows.Media.Ocr.OcrEngine`` (WinRT via
   PowerShell) when available, falling back to ``tesseract`` if installed on PATH.
3. **Linux** (and fallback): System ``tesseract`` CLI if installed on PATH.
4. **No backend available**: Clean, non-fatal no-op (never breaks ingest or startup;
   ``POST /api/ocr/ingest`` with pre-extracted ``ocr_text`` still works everywhere).
"""
from __future__ import annotations

import hashlib
import json
import os
import platform
import shutil
import subprocess
import tempfile
import threading
import urllib.request
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Tuple, Union
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

_SWIFT_OCR_SOURCE = r'''
import Foundation
import Vision
import AppKit

func ocrFile(at path: String) -> String {
    let url = URL(fileURLWithPath: path)
    guard let image = NSImage(contentsOf: url),
          let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        return ""
    }
    var lines: [String] = []
    let request = VNRecognizeTextRequest { req, _ in
        guard let observations = req.results as? [VNRecognizedTextObservation] else { return }
        for obs in observations {
            if let top = obs.topCandidates(1).first, top.confidence >= 0.35 {
                let text = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
                if !text.isEmpty {
                    lines.append(text)
                }
            }
        }
    }
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true

    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    do {
        try handler.perform([request])
    } catch {
        return ""
    }
    return lines.joined(separator: "\n")
}

let args = Array(CommandLine.arguments.dropFirst())
var results: [String: String] = [:]
for path in args {
    results[path] = ocrFile(at: path)
}
if let data = try? JSONSerialization.data(withJSONObject: results, options: []),
   let out = String(data: data, encoding: .utf8) {
    print(out)
}
'''

_WINDOWS_OCR_PS_SCRIPT = r'''
param([Parameter(ValueFromRemainingArguments=$true)][string[]]$Paths)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]
function Await($WinRtTask, $ResultType) {
    $netTask = $asTaskGeneric.MakeGenericMethod($ResultType).Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    $netTask.Result
}
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
$results = @{}
foreach ($p in $Paths) {
    try {
        if (-not $engine) { $results[$p] = ""; continue }
        $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($p)) ([Windows.Storage.StorageFile])
        $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
        $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        $ocr = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
        $results[$p] = ($ocr.Lines | ForEach-Object { $_.Text }) -join "`n"
    } catch {
        $results[$p] = ""
    }
}
$results | ConvertTo-Json -Compress
'''

_IMAGE_EXTENSIONS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".heic", ".tiff", ".bmp", ".gif"})


def _swift_binary_cache_path() -> Path:
    cache_root = Path(os.environ.get("XDG_CACHE_HOME") or (Path.home() / ".cache")) / "scrollmark"
    cache_root.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256(_SWIFT_OCR_SOURCE.encode("utf-8")).hexdigest()[:12]
    return cache_root / f"vision_ocr_{digest}"


def _ensure_swift_ocr_binary() -> Optional[Path]:
    if platform.system() != "Darwin":
        return None
    binary = _swift_binary_cache_path()
    if binary.exists() and os.access(binary, os.X_OK):
        return binary
    swiftc = shutil.which("swiftc")
    if not swiftc:
        return None
    with tempfile.TemporaryDirectory() as td:
        src = Path(td) / "vision_ocr.swift"
        src.write_text(_SWIFT_OCR_SOURCE, encoding="utf-8")
        tmp_bin = Path(td) / "vision_ocr"
        proc = subprocess.run(
            [swiftc, "-O", "-framework", "Vision", "-framework", "AppKit", str(src), "-o", str(tmp_bin)],
            capture_output=True,
            text=True,
            timeout=60,
        )
        if proc.returncode != 0:
            return None
        shutil.copy2(tmp_bin, binary)
        os.chmod(binary, 0o755)
    return binary


def _try_pyobjc_ocr_batch(paths: Sequence[str]) -> Optional[Dict[str, str]]:
    try:
        import Vision  # type: ignore
        import Quartz  # type: ignore
        from Foundation import NSURL  # type: ignore
    except Exception:
        return None

    results: Dict[str, str] = {}
    for p in paths:
        try:
            url = NSURL.fileURLWithPath_(p)
            src = Quartz.CGImageSourceCreateWithURL(url, None)
            if src is None:
                results[p] = ""
                continue
            cg_img = Quartz.CGImageSourceCreateImageAtIndex(src, 0, None)
            if cg_img is None:
                results[p] = ""
                continue
            request = Vision.VNRecognizeTextRequest.alloc().init()
            request.setRecognitionLevel_(Vision.VNRequestTextRecognitionLevelAccurate)
            request.setUsesLanguageCorrection_(True)
            handler = Vision.VNImageRequestHandler.alloc().initWithCGImage_options_(cg_img, None)
            ok, _err = handler.performRequests_error_([request], None)
            if not ok:
                results[p] = ""
                continue
            lines: List[str] = []
            for obs in request.results() or []:
                cands = obs.topCandidates_(1)
                if cands and len(cands) > 0 and float(cands[0].confidence()) >= 0.35:
                    s = str(cands[0].string()).strip()
                    if s:
                        lines.append(s)
            results[p] = "\n".join(lines)
        except Exception:
            results[p] = ""
    return results


def _find_powershell() -> Optional[str]:
    if platform.system() != "Windows":
        return None
    return shutil.which("powershell.exe") or shutil.which("powershell") or shutil.which("pwsh")


def _find_tesseract() -> Optional[str]:
    return shutil.which("tesseract")


def _ocr_batch_windows_winrt(paths: Sequence[str]) -> Optional[Dict[str, str]]:
    ps = _find_powershell()
    if not ps:
        return None
    out: Dict[str, str] = {}
    with tempfile.TemporaryDirectory(prefix="scrollmark_winocr_") as td:
        script_path = Path(td) / "win_ocr.ps1"
        script_path.write_text(_WINDOWS_OCR_PS_SCRIPT, encoding="utf-8")
        for start in range(0, len(paths), 16):
            chunk = paths[start : start + 16]
            try:
                proc = subprocess.run(
                    [ps, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script_path), *chunk],
                    capture_output=True,
                    text=True,
                    timeout=120,
                )
            except Exception:
                return None
            if proc.returncode == 0 and proc.stdout.strip():
                try:
                    parsed = json.loads(proc.stdout)
                    if isinstance(parsed, dict):
                        for k, v in parsed.items():
                            out[str(k)] = str(v or "")
                        continue
                except ValueError:
                    pass
            for p in chunk:
                out.setdefault(p, "")
    return out


def _ocr_batch_tesseract(paths: Sequence[str]) -> Optional[Dict[str, str]]:
    tess = _find_tesseract()
    if not tess:
        return None
    out: Dict[str, str] = {}
    for p in paths:
        try:
            proc = subprocess.run(
                [tess, p, "stdout", "--psm", "6"],
                capture_output=True,
                text=True,
                timeout=30,
            )
            out[p] = proc.stdout.strip() if proc.returncode == 0 else ""
        except Exception:
            out[p] = ""
    return out


def detect_ocr_backend() -> str:
    """Return the active local OCR backend: 'apple_vision', 'windows_ocr', 'tesseract', or 'none'."""
    sys_name = platform.system()
    if sys_name == "Darwin":
        try:
            import Vision  # type: ignore  # noqa: F401
            return "apple_vision"
        except Exception:
            if _ensure_swift_ocr_binary() is not None:
                return "apple_vision"
    if sys_name == "Windows" and _find_powershell() is not None:
        return "windows_ocr"
    if _find_tesseract() is not None:
        return "tesseract"
    return "none"


def is_apple_vision_ocr_available() -> bool:
    return detect_ocr_backend() == "apple_vision"


def is_ocr_available() -> bool:
    return detect_ocr_backend() != "none"


def ocr_image_batch(image_paths: Sequence[Union[str, Path]]) -> Dict[str, str]:
    """Run the best available local OCR backend across a batch of local image paths."""
    resolved = [str(Path(p).resolve()) for p in image_paths if Path(p).is_file()]
    if not resolved:
        return {}

    backend = detect_ocr_backend()
    if backend == "apple_vision":
        pyobjc = _try_pyobjc_ocr_batch(resolved)
        if pyobjc is not None:
            return pyobjc
        binary = _ensure_swift_ocr_binary()
        if binary is not None:
            out: Dict[str, str] = {}
            for start in range(0, len(resolved), 32):
                chunk = resolved[start : start + 32]
                proc = subprocess.run(
                    [str(binary), *chunk],
                    capture_output=True,
                    text=True,
                    timeout=120,
                )
                if proc.returncode == 0 and proc.stdout.strip():
                    try:
                        parsed = json.loads(proc.stdout)
                        if isinstance(parsed, dict):
                            for k, v in parsed.items():
                                out[str(k)] = str(v or "")
                            continue
                    except ValueError:
                        pass
                for p in chunk:
                    out.setdefault(p, "")
            return out

    if backend == "windows_ocr":
        win_out = _ocr_batch_windows_winrt(resolved)
        if win_out is not None:
            return win_out

    if backend == "tesseract" or _find_tesseract() is not None:
        tess_out = _ocr_batch_tesseract(resolved)
        if tess_out is not None:
            return tess_out

    return {p: "" for p in resolved}


def ocr_image_path(image_path: Union[str, Path]) -> str:
    resolved = str(Path(image_path).resolve())
    return ocr_image_batch([resolved]).get(resolved, "")


def backfill_media_directory_ocr(
    store: Any,
    media_dir: Union[str, Path],
    *,
    max_files: int = 500,
) -> Dict[str, Any]:
    """Scan a downloaded Scrollmark media directory (`<tweet_id>_*.jpg/png`), run Apple Vision
    OCR on images whose tweets have empty `ocr_text`, and update the FTS5 index incrementally."""
    root = Path(media_dir)
    if not root.is_dir():
        return {"ok": False, "error": f"not a directory: {root}", "processed": 0, "updated": 0}

    tweet_to_files: Dict[str, List[Path]] = {}
    scanned = 0
    for path in sorted(root.rglob("*")):
        if not path.is_file() or path.suffix.lower() not in _IMAGE_EXTENSIONS:
            continue
        # Match Scrollmark filenames containing a 15-20 digit Twitter Snowflake tweet ID.
        stem_parts = path.stem.replace("-", "_").split("_")
        tweet_id = next((part for part in stem_parts if part.isdigit() and 15 <= len(part) <= 20), "")
        if not tweet_id:
            continue
        tweet_to_files.setdefault(tweet_id, []).append(path)
        scanned += 1
        if scanned >= max_files:
            break

    all_paths = [p for files in tweet_to_files.values() for p in files]
    ocr_map = ocr_image_batch(all_paths)

    updated = 0
    for tweet_id, files in tweet_to_files.items():
        texts = [ocr_map.get(str(f.resolve()), "").strip() for f in files]
        combined = "\n".join(t for t in texts if t).strip()
        if combined and store.update_tweet_ocr(tweet_id, combined):
            updated += 1

    return {
        "ok": True,
        "scanned_files": len(all_paths),
        "matched_tweets": len(tweet_to_files),
        "updated_tweets": updated,
    }


def extract_photo_urls_from_raw_json(raw_json: str) -> List[str]:
    """Extract allowlisted `pbs.twimg.com` photo URLs formatted at `?name=medium` for fast OCR."""
    if not raw_json:
        return []
    try:
        obj = json.loads(raw_json)
    except ValueError:
        return []
    if not isinstance(obj, dict):
        return []
    legacy = obj.get("legacy") if isinstance(obj.get("legacy"), dict) else {}
    ext = legacy.get("extended_entities") if isinstance(legacy.get("extended_entities"), dict) else {}
    ent = legacy.get("entities") if isinstance(legacy.get("entities"), dict) else {}
    media = ext.get("media") if isinstance(ext.get("media"), list) else ent.get("media")
    if not isinstance(media, list):
        return []

    out: List[str] = []
    seen = set()
    for item in media:
        if not isinstance(item, dict):
            continue
        mtype = str(item.get("type") or "").lower()
        if mtype and mtype != "photo":
            continue
        raw_url = str(item.get("media_url_https") or "").strip()
        if not raw_url:
            continue
        try:
            parsed = urlsplit(raw_url)
        except ValueError:
            continue
        if parsed.scheme != "https" or (parsed.hostname or "").lower() != "pbs.twimg.com":
            continue
        # Request `?name=medium` to minimize bandwidth while preserving sharp text readability.
        qs = dict(parse_qsl(parsed.query))
        qs["name"] = "medium"
        sized_url = urlunsplit((parsed.scheme, parsed.netloc, parsed.path, urlencode(qs), ""))
        if sized_url not in seen:
            seen.add(sized_url)
            out.append(sized_url)
    return out


def _download_twimg_to_temp(url: str, dest: Path, timeout: float = 8.0) -> bool:
    try:
        parsed = urlsplit(url)
    except ValueError:
        return False
    if parsed.scheme != "https" or (parsed.hostname or "").lower() != "pbs.twimg.com":
        return False
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "ScrollmarkCompanion/1.0 (+transient-ocr)"},
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = resp.read(8 * 1024 * 1024)
        if not data:
            return False
        dest.write_bytes(data)
        return True
    except Exception:
        return False


def ocr_bookmarked_media_transient(
    store: Any,
    *,
    max_tweets: int = 50,
    downloader: Optional[Callable[[str, Path], bool]] = None,
) -> Dict[str, Any]:
    """Download bookmarked media images strictly to a temporary directory, extract text
    via the best local OCR backend (Apple Vision on macOS, WinRT OCR on Windows, or
    Tesseract on Linux), index `ocr_text` into SQLite FTS5, and delete the temp files."""
    backend = detect_ocr_backend()
    if backend == "none":
        return {
            "ok": True,
            "skipped": True,
            "backend": "none",
            "processed_tweets": 0,
            "downloaded_images": 0,
            "updated_tweets": 0,
        }

    dl_fn = downloader or _download_twimg_to_temp
    rows = store.list_bookmarked_media_missing_ocr(limit=max(1, min(500, int(max_tweets or 50))))
    if not rows:
        return {"ok": True, "processed_tweets": 0, "downloaded_images": 0, "updated_tweets": 0}

    updated = 0
    downloaded = 0
    with tempfile.TemporaryDirectory(prefix="scrollmark_ocr_") as td:
        temp_dir = Path(td)
        tweet_files: Dict[str, List[Path]] = {}
        all_files: List[Path] = []
        for tweet_id, raw_json in rows:
            urls = extract_photo_urls_from_raw_json(raw_json)
            for idx, url in enumerate(urls[:4]):
                dest = temp_dir / f"{tweet_id}_{idx}.jpg"
                if dl_fn(url, dest) and dest.is_file():
                    downloaded += 1
                    tweet_files.setdefault(tweet_id, []).append(dest)
                    all_files.append(dest)

        ocr_map = ocr_image_batch(all_files) if all_files else {}
        for tweet_id, files in tweet_files.items():
            texts = [ocr_map.get(str(f.resolve()), "").strip() for f in files]
            combined = "\n".join(t for t in texts if t).strip()
            if combined and store.update_tweet_ocr(tweet_id, combined):
                updated += 1

    return {
        "ok": True,
        "backend": backend,
        "processed_tweets": len(rows),
        "downloaded_images": downloaded,
        "updated_tweets": updated,
    }


class TransientBookmarkOcrWorker:
    """Low-priority daemon worker that transiently OCRs newly ingested bookmarked media
    without blocking HTTP ingest or storing permanent image caches on disk."""

    def __init__(self, store: Any, *, batch_size: int = 16) -> None:
        self._store = store
        self._batch_size = max(1, min(64, int(batch_size)))
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None

    def start(self) -> None:
        if self._thread is not None or not is_ocr_available():
            return
        self._thread = threading.Thread(target=self._run, name="scrollmark-ocr-worker", daemon=True)
        self._thread.start()
        self._wake.set()

    def notify(self) -> None:
        self._wake.set()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()
        if self._thread is not None:
            self._thread.join(timeout=3.0)
            self._thread = None

    def _run(self) -> None:
        while not self._stop.is_set():
            self._wake.wait(timeout=30.0)
            self._wake.clear()
            if self._stop.is_set():
                break
            try:
                res = ocr_bookmarked_media_transient(self._store, max_tweets=self._batch_size)
                if res.get("processed_tweets", 0) >= self._batch_size and not self._stop.is_set():
                    self._wake.set()
            except Exception:
                pass


__all__ = [
    "detect_ocr_backend",
    "is_ocr_available",
    "is_apple_vision_ocr_available",
    "ocr_image_batch",
    "ocr_image_path",
    "backfill_media_directory_ocr",
    "extract_photo_urls_from_raw_json",
    "ocr_bookmarked_media_transient",
    "TransientBookmarkOcrWorker",
]
