"""YouTube URL helpers: extract a canonical 11-char video ID."""

from __future__ import annotations

import re
from urllib.parse import parse_qs, urlparse

_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")


class InvalidYouTubeURL(ValueError):
    """Raised when we can't pull a video ID out of a URL the user gave us."""


def extract_video_id(url: str) -> str:
    """Return the 11-character video ID for any common YouTube URL shape.

    Supported shapes:
      - https://www.youtube.com/watch?v=dQw4w9WgXcQ
      - https://youtu.be/dQw4w9WgXcQ
      - https://music.youtube.com/watch?v=dQw4w9WgXcQ
      - https://www.youtube.com/shorts/dQw4w9WgXcQ
      - https://www.youtube.com/embed/dQw4w9WgXcQ
      - dQw4w9WgXcQ  (bare ID)
    """
    if not url:
        raise InvalidYouTubeURL("empty url")

    candidate = url.strip()
    if _VIDEO_ID_RE.match(candidate):
        return candidate

    parsed = urlparse(candidate)
    host = (parsed.hostname or "").lower().removeprefix("www.")
    path = parsed.path or ""

    if host in {"youtu.be"}:
        vid = path.lstrip("/").split("/", 1)[0]
        if _VIDEO_ID_RE.match(vid):
            return vid

    if host in {"youtube.com", "m.youtube.com", "music.youtube.com"}:
        if path == "/watch":
            vs = parse_qs(parsed.query).get("v", [])
            if vs and _VIDEO_ID_RE.match(vs[0]):
                return vs[0]
        for prefix in ("/embed/", "/shorts/", "/v/", "/live/"):
            if path.startswith(prefix):
                vid = path[len(prefix):].split("/", 1)[0]
                if _VIDEO_ID_RE.match(vid):
                    return vid

    raise InvalidYouTubeURL(f"couldn't parse a video ID from {url!r}")
