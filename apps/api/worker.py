"""RQ worker entrypoint.

Run with:
    python -m apps.api.worker

Uses ``SimpleWorker``, which runs each job in-process instead of fork()ing a
child. The default ``Worker`` fork model breaks on macOS as soon as a job
touches torch / Demucs / any Objective-C-linked library — the forked child
aborts with SIGABRT (the classic "may have been in progress in another thread
when fork() was called" failure). Running in-process is slower to recover from
a hard crash but safe on every platform; perfectly fine for a single-user
local instance.
"""

from __future__ import annotations

import logging
import os
import sys

from rq import SimpleWorker

from . import config
from .jobs import get_queue, get_redis

# Belt-and-braces: even though SimpleWorker doesn't fork, some Apple libs check
# this env var and complain. Setting it is harmless on Linux.
os.environ.setdefault("OBJC_DISABLE_INITIALIZE_FORK_SAFETY", "YES")

# Point Python's `ssl` module at certifi's CA bundle. The python.org Python
# build on macOS doesn't trust the system keychain, so without this yt-dlp
# fails with "certificate verify failed" on every YouTube request.
try:
    import certifi
    os.environ.setdefault("SSL_CERT_FILE", certifi.where())
    os.environ.setdefault("REQUESTS_CA_BUNDLE", certifi.where())
except ImportError:
    pass

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
log = logging.getLogger("strand.worker")


def main() -> None:
    config.ensure_dirs()
    redis = get_redis()
    try:
        redis.ping()
    except Exception as e:
        raise SystemExit(f"could not reach Redis at {config.REDIS_URL}: {e}")

    queue = get_queue()
    worker = SimpleWorker([queue], connection=redis)
    log.info(
        "strand worker listening on queue=%s redis=%s",
        config.RQ_QUEUE_NAME,
        config.REDIS_URL,
    )
    # Flush logs so the background terminal trace shows pipeline progress live.
    sys.stdout.reconfigure(line_buffering=True)
    worker.work(with_scheduler=False)


if __name__ == "__main__":
    main()
