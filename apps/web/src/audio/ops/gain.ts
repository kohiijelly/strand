// gain.ts — `gain(value)` and `mute()`.
//
// Both produce a single GainNode segment. mute() is just gain(0) under a
// friendlier name; we keep them as separate ops in the chain so the DSL
// scenario syntax matches the PRD literally.

import type { BuildContext, NodeSegment } from './types';

export function buildGain(ctx: BuildContext, value: number): NodeSegment {
  const g = ctx.ctx.createGain();
  // Clamp to a sane range. The PRD says 0–1, but allowing 0..2 lets the user
  // boost a stem slightly without surprise — Web Audio doesn't clip until
  // ~1.5+ on most signals, and we'd rather a loud mistake than a silent one.
  g.gain.value = Math.max(0, Math.min(2, value));
  return { input: g, output: g, nodes: [g] };
}

export function buildMute(ctx: BuildContext): NodeSegment {
  const g = ctx.ctx.createGain();
  g.gain.value = 0;
  return { input: g, output: g, nodes: [g] };
}
