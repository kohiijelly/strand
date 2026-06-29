// globals.ts — the curated globals injected into user code.
//
// Order matters! The argument list passed to `new Function(...)` must line up
// 1:1 with the order user code expects to receive them. PRD §10.2 specifies:
//
//   vocals, drums, bass, other, a, b, transition, mix, xfade, swap,
//   autoMix, bars, beats, rise, fall, sweep
//
// Most of these are *factory-built* per-evaluation by the evaluator so they
// can close over the in-flight EvalContext (where mix routes, events, and
// deck ops get appended). What lives in this file are the verb-agnostic
// helpers (rise/fall/sweep/bars/beats) plus the shape definitions.

import type { DeckStem } from '../audio/stem';

// --------------------------------------------------------------------------
// Deck handles
// --------------------------------------------------------------------------

/** The runtime object the user reaches via `a` and `b` in their code.
 *  Exposes per-stem `DeckStem` instances and a `sync()` method that records
 *  a deck-level sync op into the current evaluation context. */
export type DeckHandle = {
  /** The deck key this handle represents. Used by `mix(...)` etc. */
  readonly key: 'a' | 'b';
  readonly vocals: DeckStem;
  readonly drums: DeckStem;
  readonly bass: DeckStem;
  readonly other: DeckStem;
  /** Match this deck's BPM (and, conceptually, downbeat) to `other`. */
  sync(other: DeckHandle): DeckHandle;
};

// --------------------------------------------------------------------------
// Cross-deck verb signatures
//
// The actual implementations are constructed per-evaluation by the evaluator
// (see ./evaluator.ts → makeCrossDeckVerbs). The signatures here are the
// public API surface.
// --------------------------------------------------------------------------

export type MixArg = DeckStem;
export type MixFn = (...stems: MixArg[]) => void;
export type XfadeFn = (from: DeckHandle, to: DeckHandle, bars: number) => void;
export type SwapFn = (
  from: DeckHandle,
  to: DeckHandle,
  stemName: 'vocals' | 'drums' | 'bass' | 'other',
) => void;

/** Builder returned by `transition(a, b, bars)`. Chainable .at() calls
 *  register stem handoffs at specific bar offsets within the transition. */
export type TransitionBuilder = {
  at(
    atBars: number,
    opts: { swap: 'vocals' | 'drums' | 'bass' | 'other' },
  ): TransitionBuilder;
};

export type TransitionFn = (
  from: DeckHandle,
  to: DeckHandle,
  bars: number,
) => TransitionBuilder;

export type AutoMixFn = (from: DeckHandle, to: DeckHandle) => void;

// --------------------------------------------------------------------------
// Modulation helpers
//
// These return *static placeholders* (the midpoint of the range). True
// time-varying modulation needs AudioParam scheduling tied to the transport
// position; that's queued for v1.1. The placeholders let user code that
// types `bass.lowpass(sweep(20000, 200, 8))` evaluate cleanly today.
// --------------------------------------------------------------------------

export function rise(from: number, to: number, _bars = 4): number {
  return (from + to) / 2;
}
export function fall(from: number, to: number, _bars = 4): number {
  return (from + to) / 2;
}
export function sweep(
  from: number,
  to: number,
  _bars = 4,
  _curve: 'exp' | 'linear' = 'exp',
): number {
  return (from + to) / 2;
}

// --------------------------------------------------------------------------
// Time helpers — `bars` and `beats` are scalars users multiply by. One bar
// = 4 beats (4/4 time). The actual tempo lives in the engine, so these stay
// purely musical.
// --------------------------------------------------------------------------

export const bars = 1;
export const beats = 1;

// --------------------------------------------------------------------------
// Globals object the evaluator splays into `new Function`. Cross-deck verbs
// and deck handles get built per-evaluation; the rest are module-scope.
// --------------------------------------------------------------------------

export type Globals = {
  vocals: DeckStem;
  drums: DeckStem;
  bass: DeckStem;
  other: DeckStem;
  /** Always a real handle. When the deck isn't loaded, methods on this handle
   *  silently no-op so two-deck DSL code can sit in the editor without
   *  throwing — it just goes dormant until both decks are present. */
  a: DeckHandle;
  b: DeckHandle;
  transition: TransitionFn;
  mix: MixFn;
  xfade: XfadeFn;
  swap: SwapFn;
  autoMix: AutoMixFn;
  bars: typeof bars;
  beats: typeof beats;
  rise: typeof rise;
  fall: typeof fall;
  sweep: typeof sweep;
};

/** Param-name order is the source of truth for the `new Function` argument
 *  list; the evaluator looks these up in order. Keep in sync with Globals. */
export const GLOBAL_PARAM_NAMES = [
  'vocals',
  'drums',
  'bass',
  'other',
  'a',
  'b',
  'transition',
  'mix',
  'xfade',
  'swap',
  'autoMix',
  'bars',
  'beats',
  'rise',
  'fall',
  'sweep',
] as const;
