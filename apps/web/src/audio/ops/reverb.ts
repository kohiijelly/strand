// reverb.ts — `reverb(amount)`.
//
// Implementation: ConvolverNode with a synthesized impulse response (decaying
// white noise stereo) plus a dry/wet mixer. `amount` ∈ [0, 1] maps to wet
// level; dry stays at 1 so the reverb feels like an addition, not a swap.
//
// We cache the IR per AudioContext because it's the same buffer regardless of
// `amount` — the only thing that changes per call is the wet-gain ratio.

import type { BuildContext, NodeSegment } from './types';

const irCache = new WeakMap<AudioContext, AudioBuffer>();

function getImpulseResponse(ctx: AudioContext): AudioBuffer {
  const cached = irCache.get(ctx);
  if (cached) return cached;
  const durationSec = 2.0;
  const decay = 2.5;
  const length = Math.floor(ctx.sampleRate * durationSec);
  const ir = ctx.createBuffer(2, length, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const data = ir.getChannelData(ch);
    for (let i = 0; i < length; i++) {
      // White noise * (1 - i/length)^decay → exponential-ish envelope. The
      // particular curve isn't musically rigorous but produces a usable
      // generic-room reverb sound for the DSL.
      const env = Math.pow(1 - i / length, decay);
      data[i] = (Math.random() * 2 - 1) * env;
    }
  }
  irCache.set(ctx, ir);
  return ir;
}

export function buildReverb(ctx: BuildContext, amount: number): NodeSegment {
  const a = ctx.ctx;
  const wetAmount = Math.max(0, Math.min(1, amount));

  // Topology:
  //   input ─┬─ dry ──────────────── output
  //          └─ conv ─ wet ─────────── ↑
  const input = a.createGain();
  const output = a.createGain();
  const dry = a.createGain();
  const wet = a.createGain();
  const conv = a.createConvolver();
  conv.buffer = getImpulseResponse(a);

  // Keep the dry signal at unity so the reverb is purely additive — this
  // matches every user's expectation of "amount = how loud the reverb is".
  dry.gain.value = 1;
  wet.gain.value = wetAmount;

  input.connect(dry).connect(output);
  input.connect(conv).connect(wet).connect(output);

  return { input, output, nodes: [input, output, dry, wet, conv] };
}
