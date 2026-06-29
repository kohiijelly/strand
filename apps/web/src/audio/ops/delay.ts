// delay.ts — `delay(beats, feedback)`.
//
// Tempo-synced feedback delay. "beats" is measured in quarter notes
// (the foot-tapping unit), so delay(1) is one beat, delay(1/4) is a sixteenth.
// We multiply by 60/bpm to get seconds.
//
// Feedback is capped at 0.95 to keep the loop from blowing up — anything
// higher and the signal screams forever, which is funny for two seconds and
// then ruins everyone's day.

import type { BuildContext, NodeSegment } from './types';

const MAX_DELAY_SECONDS = 2.0;

export function buildDelay(
  ctx: BuildContext,
  beats: number,
  feedback: number,
): NodeSegment {
  const a = ctx.ctx;
  const beatSec = 60 / Math.max(1, ctx.bpm);
  const delaySec = Math.max(
    0.001,
    Math.min(MAX_DELAY_SECONDS, beats * beatSec),
  );
  const fb = Math.max(0, Math.min(0.95, feedback));

  // Topology:
  //   input ─┬─ dry ─────────────────── output
  //          └─ delay ─┬─ wet ─────────── ↑
  //                    └─ feedbackGain ── back into delay (loop)
  const input = a.createGain();
  const output = a.createGain();
  const dry = a.createGain();
  const wet = a.createGain();
  const delay = a.createDelay(MAX_DELAY_SECONDS);
  const fbGain = a.createGain();

  dry.gain.value = 1;
  wet.gain.value = 0.6;
  delay.delayTime.value = delaySec;
  fbGain.gain.value = fb;

  input.connect(dry).connect(output);
  input.connect(delay);
  delay.connect(wet).connect(output);
  delay.connect(fbGain).connect(delay);

  return { input, output, nodes: [input, output, dry, wet, delay, fbGain] };
}
