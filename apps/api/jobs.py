"""Job enqueue / lookup helpers shared by main.py and worker.py."""

from __future__ import annotations

from typing import Optional

from redis import Redis
from rq import Queue
from rq.job import Job, JobStatus as RQJobStatus

from . import config

# Module-level singleton — Redis client is cheap and thread-safe.
_redis: Optional[Redis] = None
_queue: Optional[Queue] = None


def get_redis() -> Redis:
    global _redis
    if _redis is None:
        _redis = Redis.from_url(config.REDIS_URL)
    return _redis


def get_queue() -> Queue:
    global _queue
    if _queue is None:
        _queue = Queue(
            name=config.RQ_QUEUE_NAME,
            connection=get_redis(),
            default_timeout=config.RQ_JOB_TIMEOUT_SECONDS,
        )
    return _queue


def enqueue_process(url: str) -> Job:
    """Push a process_video(url) job onto the queue. Returns the RQ Job."""
    q = get_queue()
    # Import lazily so importing this module doesn't drag in torch/librosa.
    from .pipeline import process_video
    return q.enqueue(process_video, url, job_timeout=config.RQ_JOB_TIMEOUT_SECONDS)


def fetch_job(job_id: str) -> Optional[Job]:
    try:
        return Job.fetch(job_id, connection=get_redis())
    except Exception:
        return None


def translate_status(job: Job) -> dict:
    """Translate an RQ Job's state + meta into the public /jobs response shape.

    The pipeline writes ``status`` and ``progress`` into ``job.meta`` as it
    runs (see pipeline._report); we prefer those for the user-visible status
    because they distinguish downloading / separating / encoding, which RQ
    itself can't.
    """
    rq_status = job.get_status(refresh=True)
    meta = job.meta or {}

    status: str
    if rq_status == RQJobStatus.FAILED:
        status = "failed"
    elif rq_status == RQJobStatus.FINISHED:
        status = "done"
    elif rq_status == RQJobStatus.QUEUED:
        status = "queued"
    else:
        # STARTED / DEFERRED / SCHEDULED — the worker is (or will be) running
        # the job. Trust the pipeline's own stage label if it set one.
        status = str(meta.get("status") or "queued")

    progress = float(meta.get("progress") or 0.0)
    video_id = meta.get("video_id")
    error = None
    if status == "failed":
        # exc_info is RQ's serialized traceback. Surface only its last line so
        # the client doesn't get a 4 kB traceback.
        exc = getattr(job, "exc_info", None) or meta.get("error")
        if exc:
            last = [ln for ln in str(exc).strip().splitlines() if ln.strip()]
            error = last[-1] if last else str(exc)

    out: dict = {"status": status, "progress": progress}
    if video_id:
        out["video_id"] = video_id
    if error:
        out["error"] = error
    return out
