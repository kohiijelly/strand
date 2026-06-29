// pan.ts — `pan(pos)` via a StereoPannerNode. `pos` ∈ [-1, 1].

import type { BuildContext, NodeSegment } from './types';

export function buildPan(ctx: BuildContext, pos: number): NodeSegment {
  const p = ctx.ctx.createStereoPanner();
  p.pan.value = Math.max(-1, Math.min(1, pos));
  return { input: p, output: p, nodes: [p] };
}
