// client.ts — talks to FastAPI. Will own /process + /jobs polling + stem URL builders.
// Lightweight stub for now; expanded in Week 2 when the UI consumes it.

export type ProcessRequest = {
  url: string;
  deck: 'a' | 'b';
};

export type ProcessResponse = {
  job_id: string;
  cached: boolean;
  video_id?: string;
};

export type JobStatus =
  | 'queued'
  | 'downloading'
  | 'separating'
  | 'encoding'
  | 'done'
  | 'failed';

export type JobStatusResponse = {
  status: JobStatus;
  progress: number;
  video_id?: string;
  error?: string;
};

export type TrackMeta = {
  video_id: string;
  title: string;
  artist?: string | null;
  duration_seconds: number;
  bpm: number;
  downbeat_offset_seconds: number;
  stems: Array<'vocals' | 'drums' | 'bass' | 'other'>;
  processed_at: string;
  demucs_model: string;
};

const API_BASE = ''; // same-origin via Vite proxy in dev

export async function postProcess(req: ProcessRequest): Promise<ProcessResponse> {
  const r = await fetch(`${API_BASE}/process`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(req),
  });
  if (!r.ok) throw new Error(`POST /process failed: ${r.status}`);
  return r.json();
}

export async function getJob(jobId: string): Promise<JobStatusResponse> {
  const r = await fetch(`${API_BASE}/jobs/${jobId}`);
  if (!r.ok) throw new Error(`GET /jobs/${jobId} failed: ${r.status}`);
  return r.json();
}

export async function getMeta(videoId: string): Promise<TrackMeta> {
  const r = await fetch(`${API_BASE}/tracks/${videoId}/meta.json`);
  if (!r.ok) throw new Error(`GET meta for ${videoId} failed: ${r.status}`);
  return r.json();
}

export function stemUrl(videoId: string, stem: 'vocals' | 'drums' | 'bass' | 'other') {
  return `${API_BASE}/tracks/${videoId}/${stem}.opus`;
}

export function metaUrl(videoId: string) {
  return `${API_BASE}/tracks/${videoId}/meta.json`;
}
