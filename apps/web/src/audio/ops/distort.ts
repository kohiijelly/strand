// distort.ts — `distort(amount)` via a soft-clip waveshaper curve.

import type { BuildContext, NodeSegment } from './types';

const CURVE_LENGTH = 4096;

function distortCurve(amount: number): Float32Array<ArrayBuffer> {
  // Standard "k" soft-clipper: y = (1+k)·x / (1+k|x|). Scaled `amount` to a
  // useful gain range. Doubling amount roughly doubles perceived crunch.
  const k = Math.max(0, Math.min(1, amount)) * 80;
  // See bitcrush.ts for why we back the array with an explicit ArrayBuffer.
  const curve = new Float32Array(new ArrayBuffer(CURVE_LENGTH * 4));
  for (let i = 0; i < CURVE_LENGTH; i++) {
    const x = (i / (CURVE_LENGTH - 1)) * 2 - 1;
    curve[i] = ((1 + k) * x) / (1 + k * Math.abs(x));
  }
  return curve;
}

export function buildDistort(ctx: BuildContext, amount: number): NodeSegment {
  const shaper = ctx.ctx.createWaveShaper();
  shaper.curve = distortCurve(amount);
  shaper.oversample = '2x';
  return { input: shaper, output: shaper, nodes: [shaper] };
}
