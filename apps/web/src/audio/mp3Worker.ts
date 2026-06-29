// mp3Worker.ts — encodes a rendered AudioBuffer's PCM samples to MP3 using
// lamejs. Lives in a Web Worker so a multi-megabyte encode doesn't stall the
// audio playback or React's render loop.
//
// Protocol:
//   incoming: { left: Float32Array, right: Float32Array, sampleRate: number, kbps: number }
//   outgoing: { ok: true, blob: Blob } | { ok: false, error: string }

import { Mp3Encoder } from '@breezystack/lamejs';

type In = {
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
  kbps: number;
};

type Out =
  | { ok: true; blob: Blob }
  | { ok: false; error: string };

self.onmessage = (e: MessageEvent<In>) => {
  try {
    const { left, right, sampleRate, kbps } = e.data;
    const encoder = new Mp3Encoder(2, sampleRate, kbps);

    const leftI16 = floatToInt16(left);
    const rightI16 = floatToInt16(right);

    const BLOCK = 1152;
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < leftI16.length; i += BLOCK) {
      const lc = leftI16.subarray(i, i + BLOCK);
      const rc = rightI16.subarray(i, i + BLOCK);
      const buf = encoder.encodeBuffer(lc, rc);
      if (buf.length > 0) chunks.push(buf);
    }
    const tail = encoder.flush();
    if (tail.length > 0) chunks.push(tail);

    // Blob's BlobPart accepts Uint8Array. The TS narrowing dance keeps the
    // strict-mode compiler happy with mixed ArrayBuffer/SharedArrayBuffer
    // backing buffers without needing an explicit cast.
    const blob = new Blob(chunks as BlobPart[], { type: 'audio/mp3' });
    const out: Out = { ok: true, blob };
    (self as unknown as Worker).postMessage(out);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const out: Out = { ok: false, error: msg };
    (self as unknown as Worker).postMessage(out);
  }
};

/** Convert Float32 (-1..1) audio samples to Int16. lamejs wants signed
 *  16-bit PCM. Clamping avoids overflow on samples that have clipped. */
function floatToInt16(src: Float32Array): Int16Array {
  const out = new Int16Array(src.length);
  for (let i = 0; i < src.length; i++) {
    const s = Math.max(-1, Math.min(1, src[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}
