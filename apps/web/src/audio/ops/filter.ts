// filter.ts — biquad filter wrappers (lowpass, highpass, bandpass).
//
// We use Web Audio's BiquadFilterNode (2-pole, defaults to Q≈0.707 which is
// the gentle Butterworth response the PRD's verb table implies). Frequency is
// clamped to [10 Hz, Nyquist] to avoid the user typing 0 and producing
// NaN output.

import type { BuildContext, NodeSegment } from './types';

function clampHz(ctx: AudioContext, hz: number): number {
  const nyq = ctx.sampleRate / 2;
  return Math.max(10, Math.min(nyq - 1, hz));
}

export function buildLowpass(ctx: BuildContext, hz: number): NodeSegment {
  const f = ctx.ctx.createBiquadFilter();
  f.type = 'lowpass';
  f.frequency.value = clampHz(ctx.ctx, hz);
  return { input: f, output: f, nodes: [f] };
}

export function buildHighpass(ctx: BuildContext, hz: number): NodeSegment {
  const f = ctx.ctx.createBiquadFilter();
  f.type = 'highpass';
  f.frequency.value = clampHz(ctx.ctx, hz);
  return { input: f, output: f, nodes: [f] };
}

export function buildBandpass(
  ctx: BuildContext,
  low: number,
  high: number,
): NodeSegment {
  // PRD §10.4 defines bandpass as "Combined low + high" — i.e. a highpass
  // followed by a lowpass, not Web Audio's bandpass (which is a single Q).
  // This matches the user's mental model: "keep what's between `low` and
  // `high`".
  const hp = ctx.ctx.createBiquadFilter();
  hp.type = 'highpass';
  hp.frequency.value = clampHz(ctx.ctx, low);
  const lp = ctx.ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = clampHz(ctx.ctx, high);
  hp.connect(lp);
  return { input: hp, output: lp, nodes: [hp, lp] };
}
