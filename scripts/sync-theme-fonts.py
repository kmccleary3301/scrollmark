#!/usr/bin/env python3
"""Subset local theme font sources into Latin WOFF2 assets for Scrollmark."""

from __future__ import annotations

import os
from pathlib import Path
from urllib.request import Request, urlopen

from fontTools import subset
from fontTools.ttLib import TTFont

ROOT = Path(__file__).resolve().parents[1]
FONTS_DIR = ROOT / "src/assets/fonts"
OFL_DIR = FONTS_DIR / "ofl"
PRIVATE_DIR = FONTS_DIR / "private"

APERTURE_DIR = Path(
    os.environ.get(
        "SCROLLMARK_APERTURE_FONTS_DIR",
        "~/Projects/aperture/aperture-km-embed/apps/web/public/fonts",
    )
).expanduser()
ANTHROPIC_DIR = Path(
    os.environ.get(
        "SCROLLMARK_ANTHROPIC_FONTS_DIR",
        "~/Downloads/anthropic-fonts-main/woff2-original",
    )
).expanduser()
TIEMPOS_DIR = Path(os.environ.get("SCROLLMARK_TIEMPOS_DIR", "~/Downloads/Tiempos")).expanduser()
JETBRAINS_SOURCE = Path(
    os.environ.get(
        "SCROLLMARK_JETBRAINS_MONO_SOURCE",
        "~/Projects/codex-web-agent-tools/t3code/workspace/repos/worktrees/"
        "kmcode-hotfix-20261119/apps/marketing/src/assets/fonts/jetbrains-mono-latin.woff2",
    )
).expanduser()

# Include printable Basic Latin, Latin-1 Supplement, Latin Extended-A, General
# Punctuation, Currency Symbols, Arrows, and a small set of common symbols.
UNICODE_RANGES = (
    (0x0020, 0x007E),
    (0x00A0, 0x00FF),
    (0x0100, 0x017F),
    (0x2000, 0x206F),
    (0x20A0, 0x20CF),
    (0x2190, 0x21FF),
    (0x2212, 0x2212),  # minus sign
    (0x221E, 0x221E),  # infinity
    (0x25A0, 0x25A1),  # square bullets
    (0x25B6, 0x25B6),  # play triangle
    (0x25C0, 0x25C0),  # reverse-play triangle
    (0x2713, 0x2713),  # check mark
    (0x2717, 0x2717),  # ballot x
    (0x2731, 0x2731),  # eight-spoked asterisk
)
UNICODES = {
    codepoint
    for start, end in UNICODE_RANGES
    for codepoint in range(start, end + 1)
}

IBM_PLEX_VERSION = "5.2.6"
IBM_PLEX_SOURCE_URLS = {
    "regular": (
        f"https://cdn.jsdelivr.net/npm/@fontsource/ibm-plex-sans@{IBM_PLEX_VERSION}/files/"
        "ibm-plex-sans-latin-400-normal.woff2"
    ),
    "medium": (
        f"https://cdn.jsdelivr.net/npm/@fontsource/ibm-plex-sans@{IBM_PLEX_VERSION}/files/"
        "ibm-plex-sans-latin-500-normal.woff2"
    ),
}
OFL_LICENSE_URLS = {
    "ibm-plex-sans-OFL.txt": "https://raw.githubusercontent.com/google/fonts/main/ofl/ibmplexsans/OFL.txt",
    "departure-mono-OFL.txt": (
        "https://raw.githubusercontent.com/rektdeckard/departure-mono/main/public/assets/LICENSE"
    ),
    "jetbrains-mono-OFL.txt": "https://raw.githubusercontent.com/google/fonts/main/ofl/jetbrainsmono/OFL.txt",
}


def source_path(env_name: str, default: Path) -> Path:
    return Path(os.environ.get(env_name, str(default))).expanduser()


def read_url(url: str) -> bytes:
    request = Request(url, headers={"User-Agent": "Scrollmark theme font sync"})
    with urlopen(request, timeout=30) as response:
        return response.read()


def download_to_cache(url: str, filename: str) -> Path:
    cache_dir = ROOT / ".scratch/theme-font-sources"
    cache_dir.mkdir(parents=True, exist_ok=True)
    cached = cache_dir / filename
    if not cached.is_file():
        cached.write_bytes(read_url(url))
    return cached


def required_source(path: Path, label: str) -> Path:
    if not path.is_file():
        raise FileNotFoundError(f"Missing {label} font source: {path}")
    return path


def subset_font(source: Path, destination: Path) -> None:
    font = TTFont(source)
    original_axes = (
        {axis.axisTag for axis in font["fvar"].axes} if "fvar" in font else set()
    )

    options = subset.Options()
    options.flavor = "woff2"
    options.name_IDs = [0, 1, 2, 3, 4, 5, 6, 13, 14]
    options.name_legacy = True
    options.name_languages = ["*"]
    options.layout_features = ["*"]

    subsetter = subset.Subsetter(options=options)
    subsetter.populate(unicodes=UNICODES)
    subsetter.subset(font)
    font.flavor = "woff2"
    destination.parent.mkdir(parents=True, exist_ok=True)
    font.save(destination)

    if original_axes:
        output_axes = {axis.axisTag for axis in font["fvar"].axes} if "fvar" in font else set()
        if output_axes != original_axes:
            raise RuntimeError(
                f"Variable axes changed while subsetting {source}: "
                f"expected {sorted(original_axes)}, got {sorted(output_axes)}"
            )

    print(f"{destination.relative_to(ROOT)}: {destination.stat().st_size:,} bytes")


def sync_license(destination_name: str, local_source: Path | None, url: str | None = None) -> None:
    destination = OFL_DIR / destination_name
    if local_source is not None and local_source.is_file():
        content = local_source.read_bytes()
    elif destination.is_file():
        return
    elif url is not None:
        content = read_url(url)
    else:
        raise FileNotFoundError(f"Missing OFL license source for {destination_name}")

    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_bytes(content)
    print(f"{destination.relative_to(ROOT)}: {destination.stat().st_size:,} bytes")


def main() -> None:
    OFL_DIR.mkdir(parents=True, exist_ok=True)
    PRIVATE_DIR.mkdir(parents=True, exist_ok=True)

    ofl_fonts = [
        (
            "inter-latin.woff2",
            required_source(APERTURE_DIR / "inter/InterVariable.woff2", "Inter"),
        ),
        (
            "geist-mono-latin.woff2",
            required_source(APERTURE_DIR / "geist/GeistMono-Variable.woff2", "Geist Mono"),
        ),
        (
            "departure-mono-latin.woff2",
            required_source(
                APERTURE_DIR / "departure-mono/DepartureMono-Regular.woff2", "Departure Mono"
            ),
        ),
        (
            "ibm-plex-sans-latin-400-normal.woff2",
            source_path(
                "SCROLLMARK_IBM_PLEX_SANS_400_SOURCE",
                APERTURE_DIR / "ibm-plex-sans-latin-400-normal.woff2",
            ),
        ),
        (
            "ibm-plex-sans-latin-500-normal.woff2",
            source_path(
                "SCROLLMARK_IBM_PLEX_SANS_500_SOURCE",
                APERTURE_DIR / "ibm-plex-sans-latin-500-normal.woff2",
            ),
        ),
        (
            "ibm-plex-sans-latin-600-normal.woff2",
            required_source(APERTURE_DIR / "IBMPlexSans-SemiBold.woff2", "IBM Plex Sans 600"),
        ),
        (
            "ibm-plex-sans-latin-700-normal.woff2",
            required_source(APERTURE_DIR / "IBMPlexSans-Bold.woff2", "IBM Plex Sans 700"),
        ),
        (
            "jetbrains-mono-latin.woff2",
            required_source(JETBRAINS_SOURCE, "JetBrains Mono"),
        ),
    ]

    for output_name, source in ofl_fonts:
        if not source.is_file() and output_name.startswith("ibm-plex-sans-latin-400-"):
            source = download_to_cache(IBM_PLEX_SOURCE_URLS["regular"], output_name)
        elif not source.is_file() and output_name.startswith("ibm-plex-sans-latin-500-"):
            source = download_to_cache(IBM_PLEX_SOURCE_URLS["medium"], output_name)
        else:
            source = required_source(source, output_name)
        subset_font(source, OFL_DIR / output_name)

    inter_license = source_path(
        "SCROLLMARK_INTER_OFL_SOURCE", APERTURE_DIR / "inter/OFL.txt"
    )
    geist_license = source_path(
        "SCROLLMARK_GEIST_OFL_SOURCE", APERTURE_DIR / "geist/OFL.txt"
    )
    sync_license("inter-OFL.txt", inter_license)
    sync_license("geist-mono-OFL.txt", geist_license)
    for license_name, url in OFL_LICENSE_URLS.items():
        sync_license(license_name, None, url)

    private_sources = [
        (
            "anthropic-sans-latin.woff2",
            source_path(
                "SCROLLMARK_ANTHROPIC_SANS_SOURCE",
                ANTHROPIC_DIR / "AnthropicSans-Romans.woff2",
            ),
        ),
        (
            "anthropic-serif-latin.woff2",
            source_path(
                "SCROLLMARK_ANTHROPIC_SERIF_SOURCE",
                ANTHROPIC_DIR / "AnthropicSerif-Romans.woff2",
            ),
        ),
        (
            "anthropic-mono-latin.woff2",
            source_path("SCROLLMARK_ANTHROPIC_MONO_SOURCE", ANTHROPIC_DIR / "AnthropicMono.woff2"),
        ),
        (
            "berkeley-mono-tx02-regular-latin.woff2",
            source_path(
                "SCROLLMARK_BERKELEY_TX02_REGULAR_SOURCE",
                APERTURE_DIR / "tx-02/TX-02-Regular.woff2",
            ),
        ),
        (
            "berkeley-mono-tx02-medium-latin.woff2",
            source_path(
                "SCROLLMARK_BERKELEY_TX02_MEDIUM_SOURCE",
                APERTURE_DIR / "tx-02/TX-02-Medium.woff2",
            ),
        ),
        (
            "berkeley-mono-tx02-bold-latin.woff2",
            source_path(
                "SCROLLMARK_BERKELEY_TX02_BOLD_SOURCE",
                APERTURE_DIR / "tx-02/TX-02-Bold.woff2",
            ),
        ),
        (
            "tiempos-text-regular-latin.woff2",
            source_path("SCROLLMARK_TIEMPOS_TEXT_REGULAR_SOURCE", TIEMPOS_DIR / "TiemposText-Regular.ttf"),
        ),
        (
            "tiempos-text-bold-latin.woff2",
            source_path("SCROLLMARK_TIEMPOS_TEXT_BOLD_SOURCE", TIEMPOS_DIR / "TiemposText-Bold.ttf"),
        ),
        (
            "tiempos-headline-medium-latin.woff2",
            source_path(
                "SCROLLMARK_TIEMPOS_HEADLINE_MEDIUM_SOURCE",
                TIEMPOS_DIR / "TiemposHeadline-Medium.ttf",
            ),
        ),
    ]

    for output_name, _source in private_sources:
        (PRIVATE_DIR / output_name).unlink(missing_ok=True)
    for output_name, source in private_sources:
        if not source.is_file():
            print(f"Skipping unavailable private font source: {source}")
            continue
        subset_font(source, PRIVATE_DIR / output_name)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        raise SystemExit(f"Font sync failed: {error}") from error
