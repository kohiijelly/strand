// bitcrush.ts — `bitcrush(bits)`.
//
// Bit-depth reduction via a WaveShaperNode + quantization curve. We don't do
// sample-rate reduction in v1 — bit-depth alone gives the iconic crunchy
// lo-fi character, and adding SRR cleanly requires an AudioWorkletNode that
// we don't need yet.
//
// At `bits = 8` the signal can take ±128 discrete levels; at `bits = 4`,
// ±8. Below ~3 it stops sounding like audio and starts sounding like glitch.

import type { BuildContext, NodeSegment } from './types';

const CURVE_LENGTH = 4096;

function bitcrushCurve(bits: number): Float32Array<ArrayBuffer> {
  const b = Math.max(1, Math.min(16, Math.floor(bits)));
  const steps = Math.pow(2, b - 1);
  // Backing the Float32Array with an explicit ArrayBuffer (rather than letting
  // the constructor pick) gives us Float32Array<ArrayBuffer>, which is what
  // WaveShaperNode.curve expects under TS 5.7's tightened typed-array
  // generics. The buffer is 4 bytes per float.
  const curve = new Float32Array(new ArrayBuffer(CURVE_LENGTH * 4));
  for (let i = 0; i < CURVE_LENGTH; i++) {
    const x = (i / (CURVE_LENGTH - 1)) * 2 - 1; // -1..1
    curve[i] = Math.round(x * steps) / steps;
  }
  return curve;
}

export function buildBitcrush(ctx: BuildContext, bits: number): NodeSegment {
  const shaper = ctx.ctx.createWaveShaper();
  shaper.curve = bitcrushCurve(bits);
  // 'none' = no oversampling; we want to hear the aliasing. That's the
  // whole point of bitcrush.
  shaper.oversample = 'none';
  return { input: shaper, output: shaper, nodes: [shaper] };
}
