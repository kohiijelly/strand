# Strand
From a fresh clone:

```bash
brew install ffmpeg redis
python3 -m venv .venv && source .venv/bin/activate
pip install -r apps/api/requirements.txt

# in three terminals:
redis-server
python -m apps.api.worker
uvicorn apps.api.main:app --reload --port 8000

# then:
curl -s -X POST http://localhost:8000/process \
  -H 'content-type: application/json' \
  -d '{"url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ"}'
```
