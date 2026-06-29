"""The yt-dlp → ffmpeg → demucs → opus pipeline.

Designed to be called from an RQ worker (see ``worker.py``) but is plain
synchronous Python — you can run ``process_video(...)`` directly from a REPL
for debugging. The function reports progress by calling ``rq.get_current_job()``
when it's available; otherwise it's a no-op.

Stages, matching PRD §11.2:
  1. resolve → yt-dlp metadata (also enforces the duration cap)
  2. download → audio to a temp WAV via yt-dlp + ffmpeg
  3. separate → demucs four-stem output (htdemucs by default)
  4. analyze → BPM + downbeat offset via librosa
  5. encode → ffmpeg each stem WAV → Opus 128k
  6. publish → atomically move the directory into cache/stems/{video_id}/
"""

from __future__ import annotations

import json
import logging
import shutil
import subprocess
import tempfile
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from . import config
from .youtube import extract_video_id

log = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Status reporting via RQ job meta
# ---------------------------------------------------------------------------

# Allowed values match the GET /jobs/:id status field in PRD §11.3.
PipelineStatus = str  # "queued" | "downloading" | "separating" | "encoding" | "done" | "failed"


def _report(status: PipelineStatus, progress: float, **extra) -> None:
    """Write status + progress onto the current RQ job's `meta` dict.

    When invoked outside an RQ worker (e.g. from a script), this becomes a
    no-op so the pipeline stays runnable standalone.
    """
    try:
        from rq import get_current_job
    except Exception:
        return
    try:
        job = get_current_job()
    except Exception:
        return
    if job is None:
        return
    job.meta["status"] = status
    job.meta["progress"] = float(progress)
    for k, v in extra.items():
        job.meta[k] = v
    try:
        job.save_meta()
    except Exception:
        log.exception("failed to save job meta (continuing)")


# ---------------------------------------------------------------------------
# Public entry point
# ---------------------------------------------------------------------------


class PipelineError(RuntimeError):
    """Raised for any unrecoverable error in the pipeline."""


@dataclass
class PipelineResult:
    video_id: str
    cache_dir: Path
    meta: dict


def process_video(url: str) -> dict:
    """Run the full pipeline for ``url`` and return the populated meta dict.

    Idempotent: if ``cache/stems/{video_id}/meta.json`` already exists, returns
    it without re-running. The return type is a plain dict so RQ can serialize
    it as the job's result.
    """
    config.ensure_dirs()
    video_id = extract_video_id(url)
    final_dir = config.stems_dir_for(video_id)

    cached_meta = _read_cached_meta(final_dir)
    if cached_meta is not None:
        _report("done", 1.0, video_id=video_id, cached=True)
        log.info("cache hit for %s", video_id)
        return cached_meta

    log.info("processing %s (video_id=%s)", url, video_id)
    _report("queued", 0.0, video_id=video_id)

    # Work inside a per-job temp dir. We only move into the final cache
    # location once every stem + meta.json is present, so a crash mid-pipeline
    # can't leave a half-finished cache entry.
    with tempfile.TemporaryDirectory(prefix=f"strand-{video_id}-", dir=config.TMP_DIR) as tmp:
        work = Path(tmp)
        try:
            info = _resolve_and_download(url, work)
            wav_path = _to_wav(info["audio_path"], work)
            stems = _separate(wav_path, work)
            analysis = _analyze(wav_path)
            opus_paths = _encode_opus(stems, work)
            meta = _build_meta(video_id, info, analysis, opus_paths)
            _publish(work, opus_paths, meta, final_dir)
        except PipelineError:
            _report("failed", 0.0, video_id=video_id)
            raise
        except Exception as e:
            log.exception("pipeline crashed")
            _report("failed", 0.0, video_id=video_id, error=str(e))
            raise PipelineError(str(e)) from e

    _report("done", 1.0, video_id=video_id, cached=False)
    return meta


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------


def _read_cached_meta(final_dir: Path) -> Optional[dict]:
    meta_path = final_dir / "meta.json"
    if not meta_path.exists():
        return None
    # Verify all four stems are also present; otherwise treat as miss and re-do.
    for name in config.STEM_NAMES:
        if not (final_dir / f"{name}.opus").exists():
            return None
    try:
        return json.loads(meta_path.read_text())
    except Exception:
        return None


def _run(cmd: list[str], **kwargs) -> subprocess.CompletedProcess:
    """Thin subprocess wrapper that raises PipelineError on non-zero exit."""
    log.debug("$ %s", " ".join(cmd))
    proc = subprocess.run(cmd, capture_output=True, text=True, **kwargs)
    if proc.returncode != 0:
        # Truncate stderr to keep the error readable in logs and RQ.
        stderr_tail = (proc.stderr or "").strip().splitlines()[-20:]
        raise PipelineError(
            f"{cmd[0]} failed (exit {proc.returncode}):\n" + "\n".join(stderr_tail)
        )
    return proc


def _resolve_and_download(url: str, work: Path) -> dict:
    """Stage 1+2: pull metadata, enforce duration cap, fetch best audio.

    We feed yt-dlp a *canonical* single-video URL constructed from the extracted
    video ID, because the user-pasted URL frequently has playlist params
    (``&list=RD...&start_radio=1`` for the radio-mix flow, or ``&list=...&index=N``
    for normal playlists). With those present, yt-dlp will silently chase the
    whole playlist unless ``noplaylist`` is set. We do both — strip the params
    *and* set the flag — so neither hand can hold a loaded foot-gun.
    """
    _report("downloading", 0.05)

    import yt_dlp

    video_id = extract_video_id(url)
    canonical_url = f"https://www.youtube.com/watch?v={video_id}"

    out_template = str(work / "src.%(ext)s")

    # Per-job progress hook: yt-dlp calls this on every chunk while downloading.
    # We translate the byte counts into a 0.05 → 0.2 progress band so the API
    # client can watch the download advance.
    def _hook(d: dict) -> None:
        if d.get("status") == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            done = d.get("downloaded_bytes") or 0
            if total:
                frac = max(0.0, min(1.0, done / total))
                _report("downloading", 0.05 + frac * 0.15)

    ydl_opts = {
        "outtmpl": out_template,
        # Best audio-only stream. We re-encode to wav anyway, so codec doesn't matter.
        "format": "bestaudio/best",
        # Suppress only the spammy progress bar; keep info/warning logs so the
        # worker terminal shows what yt-dlp is actually doing (useful for debugging
        # silent hangs).
        "noprogress": True,
        "restrictfilenames": True,
        # Critical: never expand a playlist. The pasted URL may carry
        # `&list=RD...` (a radio mix) which would otherwise stall the worker
        # while yt-dlp enumerates dozens of "related" tracks.
        "noplaylist": True,
        # Network sanity: bail out instead of retrying forever on a flaky link.
        "socket_timeout": 30,
        "retries": 3,
        "progress_hooks": [_hook],
        # Cap duration to avoid runaway jobs — PRD §11.5.
        "match_filter": yt_dlp.utils.match_filter_func(
            f"duration <? {config.MAX_TRACK_SECONDS}"
        ),
    }
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(canonical_url, download=True)
    except yt_dlp.utils.DownloadError as e:
        raise PipelineError(f"yt-dlp couldn't fetch the video: {e}") from e

    if info is None:
        raise PipelineError("yt-dlp returned no info (track may exceed length cap)")

    duration = float(info.get("duration") or 0.0)
    if duration > config.MAX_TRACK_SECONDS:
        raise PipelineError(
            f"track is {duration:.0f}s (>{config.MAX_TRACK_SECONDS}s limit)"
        )

    # yt-dlp renames using restrictfilenames; the real path lands in
    # info['requested_downloads'][0]['filepath'] when available, otherwise
    # we discover it on disk.
    audio_path: Optional[Path] = None
    rd = info.get("requested_downloads") or []
    if rd and rd[0].get("filepath"):
        audio_path = Path(rd[0]["filepath"])
    if audio_path is None or not audio_path.exists():
        candidates = [p for p in work.iterdir() if p.is_file() and p.stem == "src"]
        if not candidates:
            raise PipelineError("downloaded audio file not found on disk")
        audio_path = candidates[0]

    _report("downloading", 0.2)
    return {
        "audio_path": audio_path,
        "title": info.get("title") or "Unknown",
        "artist": info.get("artist") or info.get("uploader"),
        "duration_seconds": duration,
    }


def _to_wav(audio_path: Path, work: Path) -> Path:
    """Stage 3: re-encode to 44.1 kHz / 16-bit stereo WAV. Demucs wants PCM."""
    wav = work / "src.wav"
    _run(
        [
            "ffmpeg",
            "-y",
            "-i",
            str(audio_path),
            "-ac",
            "2",
            "-ar",
            "44100",
            "-sample_fmt",
            "s16",
            str(wav),
        ]
    )
    return wav


def _separate(wav_path: Path, work: Path) -> dict[str, Path]:
    """Stage 4: run Demucs htdemucs, return dict of {stem_name: wav_path}."""
    _report("separating", 0.3)
    out_root = work / "demucs"
    out_root.mkdir(exist_ok=True)

    # `python -m demucs` is more reliable than the `demucs` console-script
    # entrypoint across virtualenvs.
    import sys

    _run(
        [
            sys.executable,
            "-m",
            "demucs.separate",
            "-n",
            config.DEMUCS_MODEL,
            "--out",
            str(out_root),
            str(wav_path),
        ]
    )

    # Demucs writes to <out>/<model>/<input-stem>/{vocals,drums,bass,other}.wav
    model_dir = out_root / config.DEMUCS_MODEL
    track_dirs = [p for p in model_dir.iterdir() if p.is_dir()] if model_dir.exists() else []
    if not track_dirs:
        raise PipelineError("demucs produced no output directory")
    track_dir = track_dirs[0]

    stems: dict[str, Path] = {}
    for name in config.STEM_NAMES:
        p = track_dir / f"{name}.wav"
        if not p.exists():
            raise PipelineError(f"demucs missing stem: {name}")
        stems[name] = p

    _report("separating", 0.75)
    return stems


def _analyze(wav_path: Path) -> dict:
    """Stage 5: BPM + downbeat offset. Fails soft — analysis isn't load-bearing."""
    try:
        import librosa  # heavy import; only do it when we actually need it
        y, sr = librosa.load(str(wav_path), mono=True)
        tempo, beat_frames = librosa.beat.beat_track(y=y, sr=sr)
        tempo_val = float(tempo[0] if hasattr(tempo, "__len__") else tempo)
        beat_times = librosa.frames_to_time(beat_frames, sr=sr)
        downbeat_offset = float(beat_times[0]) if len(beat_times) > 0 else 0.0
        return {"bpm": round(tempo_val, 2), "downbeat_offset_seconds": round(downbeat_offset, 4)}
    except Exception:
        log.exception("BPM detection failed; falling back to placeholder")
        # Placeholder values per the Week 1 milestone language.
        return {"bpm": 120.0, "downbeat_offset_seconds": 0.0}


def _encode_opus(stems: dict[str, Path], work: Path) -> dict[str, Path]:
    """Stage 6: ffmpeg each stem WAV → Opus at config.OPUS_BITRATE."""
    _report("encoding", 0.85)
    out_dir = work / "opus"
    out_dir.mkdir(exist_ok=True)
    opus_paths: dict[str, Path] = {}
    for name, wav in stems.items():
        opus = out_dir / f"{name}.opus"
        _run(
            [
                "ffmpeg",
                "-y",
                "-i",
                str(wav),
                "-c:a",
                "libopus",
                "-b:a",
                config.OPUS_BITRATE,
                # Keep stereo; demucs already outputs stereo.
                "-ac",
                "2",
                str(opus),
            ]
        )
        opus_paths[name] = opus
    _report("encoding", 0.95)
    return opus_paths


def _build_meta(video_id: str, info: dict, analysis: dict, opus_paths: dict[str, Path]) -> dict:
    return {
        "video_id": video_id,
        "title": info["title"],
        "artist": info.get("artist"),
        "duration_seconds": round(float(info.get("duration_seconds") or 0.0), 3),
        "bpm": analysis["bpm"],
        "downbeat_offset_seconds": analysis["downbeat_offset_seconds"],
        "stems": list(opus_paths.keys()),
        "processed_at": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "demucs_model": config.DEMUCS_MODEL,
    }


def _publish(work: Path, opus_paths: dict[str, Path], meta: dict, final_dir: Path) -> None:
    """Atomically move the four .opus files + meta.json into the cache."""
    # Build a staging dir alongside the cache root, then rename it into place.
    # rename() is atomic on the same filesystem and avoids leaving half-written
    # files where the API will find them.
    staging = final_dir.with_name(final_dir.name + ".staging")
    if staging.exists():
        shutil.rmtree(staging)
    staging.mkdir(parents=True)

    for name, opus in opus_paths.items():
        shutil.copy2(opus, staging / f"{name}.opus")
    (staging / "meta.json").write_text(json.dumps(meta, indent=2))

    if final_dir.exists():
        shutil.rmtree(final_dir)
    staging.rename(final_dir)
    log.info("published %s → %s", meta["video_id"], final_dir)
