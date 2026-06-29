"""Runtime configuration for the Strand backend.

Everything tunable lives here so worker.py, main.py, and pipeline.py share one
source of truth. Override via environment variables — no .env file required for
local dev, though one is honored if python-dotenv happens to load it.
"""

from __future__ import annotations

import os
from pathlib import Path

# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------

# Repo root is the directory two levels up from this file (apps/api/config.py).
REPO_ROOT: Path = Path(__file__).resolve().parent.parent.parent

CACHE_DIR: Path = Path(os.environ.get("STRAND_CACHE_DIR", REPO_ROOT / "cache"))
STEMS_DIR: Path = CACHE_DIR / "stems"
JOBS_DIR: Path = CACHE_DIR / "jobs"
TMP_DIR: Path = CACHE_DIR / "tmp"

# ---------------------------------------------------------------------------
# Redis / RQ
# ---------------------------------------------------------------------------

REDIS_URL: str = os.environ.get("STRAND_REDIS_URL", "redis://localhost:6379/0")
RQ_QUEUE_NAME: str = os.environ.get("STRAND_QUEUE", "strand")
# Pipeline can take several minutes on CPU; default RQ timeout (180s) is too short.
RQ_JOB_TIMEOUT_SECONDS: int = int(os.environ.get("STRAND_JOB_TIMEOUT", "1800"))

# ---------------------------------------------------------------------------
# Pipeline knobs
# ---------------------------------------------------------------------------

# Reject any source longer than this so a runaway job can't pin the worker for
# half an hour. Matches the failure-modes table in PRD §11.5.
MAX_TRACK_SECONDS: int = int(os.environ.get("STRAND_MAX_TRACK_SECONDS", "600"))

# Demucs 4-stem model. `htdemucs` is the v1 choice per PRD §17.4.
DEMUCS_MODEL: str = os.environ.get("STRAND_DEMUCS_MODEL", "htdemucs")

# Opus encode bitrate. PRD §11.2 step 6: 128 kbps Opus.
OPUS_BITRATE: str = os.environ.get("STRAND_OPUS_BITRATE", "128k")

STEM_NAMES: tuple[str, ...] = ("vocals", "drums", "bass", "other")


def ensure_dirs() -> None:
    """Create every cache dir the backend writes to. Idempotent."""
    for d in (CACHE_DIR, STEMS_DIR, JOBS_DIR, TMP_DIR):
        d.mkdir(parents=True, exist_ok=True)


def stems_dir_for(video_id: str) -> Path:
    """Final on-disk location for a given video's four .opus stems + meta.json."""
    return STEMS_DIR / video_id
