"""FastAPI entrypoint for the Strand backend.

Endpoints implemented (PRD §11.3):
  POST /process            — enqueue (or short-circuit on cache hit)
  GET  /jobs/{job_id}      — poll status
  GET  /tracks/{video_id}/meta.json  — track metadata
  GET  /tracks/{video_id}/{stem}.opus — stream a stem

Run with:
    uvicorn apps.api.main:app --reload --port 8000
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Literal, Optional

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field

from . import config
from . import jobs as job_helpers
from .youtube import InvalidYouTubeURL, extract_video_id

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("strand.api")

config.ensure_dirs()

app = FastAPI(title="Strand API", version="0.1.0")

# CORS: Vite dev server runs on 5173 by default. Allow it (and 127.0.0.1 for
# parity) so the frontend can call the API directly if the proxy is off.
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    ],
    allow_methods=["*"],
    allow_headers=["*"],
)


# ---------------------------------------------------------------------------
# Schemas
# ---------------------------------------------------------------------------


class ProcessRequest(BaseModel):
    url: str = Field(..., description="YouTube URL (any common shape) or bare 11-char video ID")
    deck: Literal["a", "b"] = Field(default="a", description="Which deck to load into; informational, server doesn't care")


class ProcessResponse(BaseModel):
    job_id: Optional[str] = None
    cached: bool
    video_id: Optional[str] = None


class JobStatusResponse(BaseModel):
    status: Literal["queued", "downloading", "separating", "encoding", "done", "failed"]
    progress: float
    video_id: Optional[str] = None
    error: Optional[str] = None


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _is_fully_cached(video_id: str) -> bool:
    d = config.stems_dir_for(video_id)
    if not (d / "meta.json").exists():
        return False
    return all((d / f"{n}.opus").exists() for n in config.STEM_NAMES)


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


@app.get("/")
def root():
    return {"name": "strand", "ok": True}


@app.get("/health")
def health():
    redis_ok = False
    try:
        redis_ok = bool(job_helpers.get_redis().ping())
    except Exception as e:
        log.warning("redis ping failed: %s", e)
    return {"ok": True, "redis": redis_ok}


@app.post("/process", response_model=ProcessResponse)
def process(req: ProcessRequest):
    try:
        video_id = extract_video_id(req.url)
    except InvalidYouTubeURL as e:
        raise HTTPException(status_code=400, detail=str(e))

    if _is_fully_cached(video_id):
        log.info("/process cache hit %s", video_id)
        return ProcessResponse(cached=True, video_id=video_id)

    try:
        job = job_helpers.enqueue_process(req.url)
    except Exception as e:
        log.exception("failed to enqueue job")
        raise HTTPException(status_code=503, detail=f"queue unavailable: {e}")

    log.info("/process queued job=%s video_id=%s", job.id, video_id)
    return ProcessResponse(job_id=job.id, cached=False, video_id=video_id)


@app.get("/jobs/{job_id}", response_model=JobStatusResponse)
def get_job(job_id: str):
    job = job_helpers.fetch_job(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="job not found")
    return JobStatusResponse(**job_helpers.translate_status(job))


@app.get("/tracks/{video_id}/meta.json")
def get_meta(video_id: str):
    path = config.stems_dir_for(video_id) / "meta.json"
    if not path.exists():
        raise HTTPException(status_code=404, detail="meta not found")
    return JSONResponse(content=_read_json(path))


@app.get("/tracks/{video_id}/{stem}.opus")
def get_stem(video_id: str, stem: str):
    if stem not in config.STEM_NAMES:
        raise HTTPException(status_code=400, detail=f"unknown stem '{stem}'")
    path = config.stems_dir_for(video_id) / f"{stem}.opus"
    if not path.exists():
        raise HTTPException(status_code=404, detail="stem not found")
    return FileResponse(
        path,
        media_type="audio/ogg",
        headers={"Cache-Control": "public, max-age=31536000, immutable"},
    )


def _read_json(path: Path) -> dict:
    import json
    return json.loads(path.read_text())
