"""Helpers for extracting MP4 URLs and following nested Monsnode pages."""
from __future__ import annotations

import base64
import html
import re
from html.parser import HTMLParser
from urllib.parse import urljoin, urlparse

_ATOB_RE = re.compile(r"atob\(\s*(['\"`])([A-Za-z0-9_+/=-]+)\1\s*\)", re.I)
_MP4_RE = re.compile(r"https?://video\.twimg\.com/[^\s'\"<>\\)\]]+?\.mp4(?:\?[^\s'\"<>\\)\]]*)?", re.I)
_PATH_RE = re.compile(r"/(?:v\d+|redirect\.php|twjn\.php)(?:[?#]|$)", re.I)


def _variants(text: str):
    """Yield original, HTML/JS-unescaped and recursively atob-decoded strings."""
    queue = [str(text or "")[:1_000_000]]
    seen = set()
    while queue and len(seen) < 24:
        value = queue.pop(0)
        if value in seen or not value:
            continue
        seen.add(value)
        yield value
        normalized = html.unescape(value).replace(r"\/", "/")
        normalized = re.sub(r"\\u0026", "&", normalized, flags=re.I)
        normalized = re.sub(r"\\u003[aA]", ">", normalized)
        normalized = re.sub(r"\\u003[cC]", "<", normalized)
        if normalized not in seen:
            queue.append(normalized)
        for match in _ATOB_RE.finditer(value):
            try:
                raw = match.group(2)
                decoded = base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)).decode("utf-8", "ignore")
            except Exception:
                continue
            if decoded and decoded not in seen:
                queue.append(decoded)


def extract_mp4_url(text: str):
    """Return a video.twimg.com MP4 URL from plain, escaped, or atob-wrapped text."""
    for value in _variants(text):
        match = _MP4_RE.search(value)
        if match:
            return match.group(0).rstrip(".,*)]\\\"'")
    return None


class _PageLinks(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.links = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag.lower() in {"iframe", "frame"}:
            value = attrs.get("src")
            if value:
                self.links.append(value)
        elif tag.lower() == "a":
            value = attrs.get("href")
            if value:
                self.links.append(value)


def extract_nested_page_urls(text: str, base_url: str, limit: int = 8):
    """Find same-origin detail/redirect/iframe pages; never follow external hosts."""
    if not text:
        return []
    parser = _PageLinks()
    try:
        parser.feed(text[:1_000_000])
    except Exception:
        pass
    for value in _variants(text):
        parser.links.extend(re.findall(r"(?:https?://[^\s'\"<>]+)?/(?:v\d+|redirect\.php|twjn\.php)(?:\?[^\s'\"<>]*)?", value, re.I))
    base = urlparse(base_url)
    allowed_host = (base.hostname or "").lower()
    result, seen = [], set()
    for raw in parser.links:
        raw = html.unescape(raw).strip().replace(r"\/", "/")
        if not raw or raw.startswith(("javascript:", "data:", "mailto:")):
            continue
        candidate = urljoin(base_url, raw)
        parsed = urlparse(candidate)
        if parsed.scheme not in {"http", "https"} or (parsed.hostname or "").lower() != allowed_host:
            continue
        if not _PATH_RE.search(parsed.path + ("?" + parsed.query if parsed.query else "")):
            continue
        if ".mp4" in parsed.path.lower() or candidate in seen:
            continue
        seen.add(candidate)
        result.append(candidate)
        if len(result) >= limit:
            break
    return result
