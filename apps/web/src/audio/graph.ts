// graph.ts — central type definitions for the audio graph and the per-stem
// chain builder that turns a list of StemOps into Web Audio nodes.
//
// Week 4 grew this from "one deck's worth of ops" to a full GraphSpec
// describing:
//   1. Per-deck per-stem op chains (8 chains total).
//   2. A `mix` array declaring which stems are routed into the final output.
//      `null` means "the default: every loaded deck's four stems play".
//   3. Per-deck deck-level ops (currently just `sync`, which retunes B to A's
//      BPM via playbackRate).
//   4. Scheduled events (`xfade`, `swap`, `transition.at`) — time-based
//      changes the engine applies via AudioParam ramps + setTimeout against
//      the AudioContext clock.
//
// The actual scheduling and routing live in engine.ts; this file owns the
// types and the per-stem chain builder.

import { buildBitcrush } from './ops/bitcrush';
import { buildDelay } from './ops/delay';
import { buildDistort } from './ops/distort';
import {
  buildBandpass,
  buildHighpass,
  buildLowpass,
} from './ops/filter';
import { buildGain, buildMute } from './ops/gain';
import { buildPan } from './ops/pan';
import { buildReverb } from './ops/reverb';
import type { BuildContext, NodeSegment } from './ops/types';
import { DECK_KEYS, STEM_NAMES, type DeckKey, type StemName } from './stems';
import type { StemOp } from './stem';

// --------------------------------------------------------------------------
// GraphSpec — the immutable description user code produces
// --------------------------------------------------------------------------

/** Per-stem op list, keyed by stem name. */
export type StemChains = Record<StemName, readonly StemOp[]>;

/** One entry in the mix-bus selector. The engine sums these stems into the
 *  master; everything else is silenced via its mix-bus gain. */
export type MixRoute = { deck: DeckKey; stem: StemName };

/** Operations the user calls on a whole deck (rather than a single stem). */
export type DeckOp =
  | { type: 'sync'; targetBpm: number }; // retune to match this BPM

/** Time-scheduled cross-deck events. The engine plays these out against the
 *  AudioContext clock starting at the moment applyGraph is called.
 *
 *  `bars` for xfade/transition is measured at deck A's BPM by convention —
 *  the same convention used by the PRD's transition examples. */
export type ScheduledEvent =
  | {
      type: 'xfade';
      from: DeckKey;
      to: DeckKey;
      /** Duration of the fade, in bars (at the `from` deck's BPM). */
      bars: number;
    }
  | {
      type: 'swap';
      from: DeckKey;
      to: DeckKey;
      stem: StemName;
    }
  | {
      type: 'transition';
      from: DeckKey;
      to: DeckKey;
      /** Total length of the transition window in bars; informational. */
      bars: number;
      /** Individual stem handoffs, each at `atBars` bars from the moment the
       *  transition is applied. */
      ats: ReadonlyArray<{ atBars: number; stem: StemName }>;
    };

export type GraphSpec = {
  decks: Record<DeckKey, { stems: StemChains; ops: readonly DeckOp[] }>;
  /** Which stems are routed to the master. `null` = play every loaded deck. */
  mix: readonly MixRoute[] | null;
  events: readonly ScheduledEvent[];
};

const emptyStemChains = (): StemChains => ({
  vocals: [],
  drums: [],
  bass: [],
  other: [],
});

export function emptyGraphSpec(): GraphSpec {
  return {
    decks: {
      a: { stems: emptyStemChains(), ops: [] },
      b: { stems: emptyStemChains(), ops: [] },
    },
    mix: null,
    events: [],
  };
}

// --------------------------------------------------------------------------
// Per-stem chain builder (unchanged from Week 3 except where noted)
// --------------------------------------------------------------------------

export type Chain = {
  input: AudioNode; // where the source node connects
  output: GainNode; // the chain-out gain used for crossfading
  nodes: AudioNode[]; // for tear-down
  /** True if any op in the chain (or its sub-chains) requested a solo. */
  hasSolo: boolean;
};

/** Build a fresh node chain for one stem's op list.
 *
 *  Top-level `gain` and `mute` ops are intentionally NOT rendered into nodes
 *  here — the engine's slider gain owns stem volume (per PRD §12.4). Inside
 *  a conditional (`every(...)`, `sometimes(...)`) those ops *are* rendered
 *  because they're a localised effect, not a global volume statement. */
export function buildChain(
  buildCtx: BuildContext,
  ops: readonly StemOp[],
  atTopLevel = true,
): Chain {
  const collected: AudioNode[] = [];
  let head: AudioNode | null = null;
  let tail: AudioNode | null = null;
  let hasSolo = false;

  const push = (seg: NodeSegment) => {
    collected.push(...seg.nodes);
    if (head === null) {
      head = seg.input;
      tail = seg.output;
    } else {
      tail!.connect(seg.input);
      tail = seg.output;
    }
  };

  for (const op of ops) {
    if (op.type === 'solo') hasSolo = true;
    const seg = compileOp(buildCtx, op, atTopLevel);
    if (seg === null) continue;
    push(seg);
  }

  const out = buildCtx.ctx.createGain();
  out.gain.value = 1;
  if (head === null) {
    return { input: out, output: out, nodes: [out], hasSolo };
  }
  tail!.connect(out);
  collected.push(out);
  return { input: head, output: out, nodes: collected, hasSolo };
}

function compileOp(
  b: BuildContext,
  op: StemOp,
  atTopLevel: boolean,
): NodeSegment | null {
  switch (op.type) {
    case 'gain':
      return atTopLevel ? null : buildGain(b, op.value);
    case 'mute':
      return atTopLevel ? null : buildMute(b);

    case 'lowpass':
      return buildLowpass(b, op.hz);
    case 'highpass':
      return buildHighpass(b, op.hz);
    case 'bandpass':
      return buildBandpass(b, op.low, op.high);
    case 'reverb':
      return buildReverb(b, op.amount);
    case 'delay':
      return buildDelay(b, op.beats, op.feedback);
    case 'bitcrush':
      return buildBitcrush(b, op.bits);
    case 'distort':
      return buildDistort(b, op.amount);
    case 'pan':
      return buildPan(b, op.pos);

    case 'solo':
      return null;

    case 'when':
      return op.cond ? buildSubChain(b, op.ops) : null;
    case 'every':
      return buildSubChain(b, op.ops);
    case 'sometimes': {
      if (Math.random() < op.p) return buildSubChain(b, op.ops);
      return null;
    }

    case 'rev':
    case 'slice':
    case 'shuffle':
    case 'stutter':
    case 'loop':
    case 'speed':
    case 'pitch':
    case 'pump':
    case 'sidechain':
      // eslint-disable-next-line no-console
      console.warn(
        `[strand] '${op.type}' is parsed but not yet rendered to audio (queued for v1.1)`,
      );
      return null;
  }
}

function buildSubChain(b: BuildContext, ops: readonly StemOp[]): NodeSegment | null {
  if (ops.length === 0) return null;
  const c = buildChain(b, ops, false);
  return { input: c.input, output: c.output, nodes: c.nodes };
}

// --------------------------------------------------------------------------
// Solo resolution
// --------------------------------------------------------------------------

/** Once all four chains are built for a single deck, mute any chain that
 *  didn't ask for solo if at least one chain did. */
export function resolveSoloMix(
  ctx: AudioContext | OfflineAudioContext,
  chains: Record<StemName, Chain>,
): void {
  const someSolo = STEM_NAMES.some((n) => chains[n].hasSolo);
  if (!someSolo) return;
  const now = ctx.currentTime;
  for (const n of STEM_NAMES) {
    const target = chains[n].hasSolo ? 1 : 0;
    const p = chains[n].output.gain;
    p.cancelScheduledValues(now);
    p.setValueAtTime(p.value, now);
    p.linearRampToValueAtTime(target, now + 0.02);
  }
}

// --------------------------------------------------------------------------
// Disposal
// --------------------------------------------------------------------------

export function disposeChain(chain: Chain): void {
  for (const n of chain.nodes) {
    try {
      n.disconnect();
    } catch {
      /* already disconnected — fine */
    }
  }
}

// --------------------------------------------------------------------------
// Slider-side extraction (unchanged from Week 3)
// --------------------------------------------------------------------------

/** Scan the top of a stem's op list for the canonical gain/mute statement
 *  that should drive the slider UI. Returns null if no top-level gain or
 *  mute is present (the slider then keeps its prior value). */
export function extractTopLevelGain(
  ops: readonly StemOp[],
): { volume: number; muted: boolean } | null {
  let touched = false;
  let volume = 1;
  let muted = false;
  for (const op of ops) {
    if (op.type === 'gain') {
      volume = Math.max(0, Math.min(1, op.value));
      muted = false;
      touched = true;
    } else if (op.type === 'mute') {
      muted = true;
      touched = true;
    }
  }
  return touched ? { volume, muted } : null;
}

// --------------------------------------------------------------------------
// Mix-route resolution
// --------------------------------------------------------------------------

/** Resolve a (possibly null) mix array into a flat record of mix-bus gains
 *  per deck per stem. `null` means "every stem is in the mix" (the implicit
 *  default).
 *
 *  Only stems whose deck is in `loadedDecks` are considered. If the user
 *  references a stem on a deck that isn't loaded, the entry is dropped
 *  silently — the engine simply has nothing to route. */
export function resolveMixRoutes(
  spec: GraphSpec,
  loadedDecks: ReadonlySet<DeckKey>,
): Record<DeckKey, Record<StemName, number>> {
  const gains: Record<DeckKey, Record<StemName, number>> = {
    a: { vocals: 0, drums: 0, bass: 0, other: 0 },
    b: { vocals: 0, drums: 0, bass: 0, other: 0 },
  };
  if (spec.mix === null) {
    for (const d of DECK_KEYS) {
      if (!loadedDecks.has(d)) continue;
      for (const s of STEM_NAMES) gains[d][s] = 1;
    }
    return gains;
  }
  for (const route of spec.mix) {
    if (!loadedDecks.has(route.deck)) continue;
    gains[route.deck][route.stem] = 1;
  }
  return gains;
}
