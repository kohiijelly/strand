# Strand API

FastAPI server + RQ worker for the Strand backend. See the top-level [PRD](../../PRD.md) §11 for the architecture overview.

## One-time setup

From the repo root:

```bash
# 1. system deps (assumes macOS)
brew install ffmpeg redis

# 2. python venv + deps (takes a few minutes — torch is large)
python3 -m venv .venv
source .venv/bin/activate
pip install -U pip
pip install -r apps/api/requirements.txt
```

## Running locally

You need three processes. Open three terminals (or use `tmux`):

```bash
# Terminal 1 — Redis
redis-server

# Terminal 2 — the worker (pulls jobs off Redis, runs yt-dlp → ffmpeg → demucs)
source .venv/bin/activate
python -m apps.api.worker

# Terminal 3 — the API server
source .venv/bin/activate
uvicorn apps.api.main:app --reload --port 8000
```

## Smoke test

```bash
# Enqueue
curl -s -X POST http://localhost:8000/process \
  -H 'content-type: application/json' \
  -d '{"url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "deck": "a"}'
# → {"job_id": "...", "cached": false, "video_id": "dQw4w9WgXcQ"}

# Poll until status == "done"
curl -s http://localhost:8000/jobs/<job_id>

# Resulting files
ls cache/stems/dQw4w9WgXcQ/
# bass.opus  drums.opus  meta.json  other.opus  vocals.opus

# Hit again — instant cache response, no job_id
curl -s -X POST http://localhost:8000/process \
  -H 'content-type: application/json' \
  -d '{"url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "deck": "a"}'
# → {"job_id": null, "cached": true, "video_id": "dQw4w9WgXcQ"}
```

## Configuration

All knobs read from env vars (defaults shown):

| Var | Default | Meaning |
|---|---|---|
| `STRAND_CACHE_DIR` | `<repo>/cache` | Where stems + jobs live on disk. |
| `STRAND_REDIS_URL` | `redis://localhost:6379/0` | Redis connection. |
| `STRAND_QUEUE` | `strand` | RQ queue name. |
| `STRAND_JOB_TIMEOUT` | `1800` | Per-job hard timeout in seconds. |
| `STRAND_MAX_TRACK_SECONDS` | `600` | Reject tracks longer than this. |
| `STRAND_DEMUCS_MODEL` | `htdemucs` | Demucs model (PRD §17.4). |
| `STRAND_OPUS_BITRATE` | `128k` | Opus encode bitrate (PRD §11.2). |
