// stem.ts — the two-layer Stem model.
//
// Internally, a `Stem` is exactly what PRD §10.3 describes: an immutable
// wrapper over a stem name + a list of pending ops. Every method returns a new
// `Stem`; the original is untouched. This is what `every(n, fn)` passes to its
// callback, so the callback can build a sub-chain without side-effecting the
// outer stem.
//
// Externally, the user's code says things like
//
//     drums.lowpass(1200).bitcrush(8)
//
// and expects "drums" itself to now have those ops applied. To reconcile the
// PRD's immutable mental model with the scenario syntax, the top-level
// `vocals` / `drums` / `bass` / `other` identifiers in user code are
// `DeckStem` instances — mutable handles that hold a reference to an
// immutable inner Stem and overwrite that reference on every call. The user
// sees fluent, "in-place" semantics; the audio graph builder sees the same
// immutable Stem trees it would have if we'd written `drums = drums.lowpass…`.

import { type DeckKey, type StemName } from './stems';

// --------------------------------------------------------------------------
// Op tree
// --------------------------------------------------------------------------

/** One operation in a stem's chain. The discriminator (`type`) is what the
 *  graph builder switches on to construct Web Audio nodes. */
export type StemOp =
  // --- Mix / volume ---
  | { type: 'gain'; value: number }
  | { type: 'mute' }
  | { type: 'solo' }
  // --- Filter ---
  | { type: 'lowpass'; hz: number }
  | { type: 'highpass'; hz: number }
  | { type: 'bandpass'; low: number; high: number }
  // --- Effects ---
  | { type: 'reverb'; amount: number }
  | { type: 'delay'; beats: number; feedback: number }
  | { type: 'bitcrush'; bits: number }
  | { type: 'distort'; amount: number }
  | { type: 'pan'; pos: number }
  // Parsed-but-not-yet-rendered effects (so PRD scenario 6.6 / 6.13 code
  // evaluates cleanly even though we don't ship the audio impl until v1.1).
  | { type: 'pump'; bpm: number; depth: number }
  | { type: 'sidechain'; source: string; depth: number }
  // --- Pitch / time (defined for parser sanity; full impl is later) ---
  | { type: 'speed'; value: number }
  | { type: 'pitch'; semitones: number }
  | { type: 'rev' }
  | { type: 'slice'; n: number }
  | { type: 'shuffle' }
  | { type: 'stutter'; n: number }
  | { type: 'loop'; startBars: number; endBars: number }
  // --- Conditionals (apply a sub-chain) ---
  | { type: 'every'; n: number; ops: readonly StemOp[] }
  | { type: 'sometimes'; p: number; ops: readonly StemOp[] }
  | { type: 'when'; cond: boolean; ops: readonly StemOp[] };

// --------------------------------------------------------------------------
// Immutable Stem
// --------------------------------------------------------------------------

/** Immutable stem reference. Every method returns a *new* Stem; the
 *  receiver is unchanged. Used as the parameter type for `every()` /
 *  `sometimes()` callbacks so user code can build a sub-chain in pure form.
 *
 *  Every Stem also remembers which deck it belongs to (`a` or `b`) so that
 *  cross-deck verbs like `mix(a.vocals, b.drums)` can tell which deck each
 *  argument came from. */
export class Stem {
  readonly deck: DeckKey;
  readonly name: StemName;
  readonly ops: readonly StemOp[];

  constructor(deck: DeckKey, name: StemName, ops: readonly StemOp[] = []) {
    this.deck = deck;
    this.name = name;
    this.ops = ops;
    Object.freeze(this);
  }

  private append(op: StemOp): Stem {
    return new Stem(this.deck, this.name, [...this.ops, op]);
  }

  // --- Mix ---
  gain(value: number): Stem {
    return this.append({ type: 'gain', value });
  }
  mute(): Stem {
    return this.append({ type: 'mute' });
  }
  solo(): Stem {
    return this.append({ type: 'solo' });
  }

  // --- Filter ---
  lowpass(hz: number): Stem {
    return this.append({ type: 'lowpass', hz });
  }
  highpass(hz: number): Stem {
    return this.append({ type: 'highpass', hz });
  }
  bandpass(low: number, high: number): Stem {
    return this.append({ type: 'bandpass', low, high });
  }

  // --- Effects ---
  reverb(amount: number): Stem {
    return this.append({ type: 'reverb', amount });
  }
  delay(beats: number, feedback = 0.3): Stem {
    return this.append({ type: 'delay', beats, feedback });
  }
  bitcrush(bits: number): Stem {
    return this.append({ type: 'bitcrush', bits });
  }
  distort(amount: number): Stem {
    return this.append({ type: 'distort', amount });
  }
  pan(pos: number): Stem {
    return this.append({ type: 'pan', pos });
  }
  pump(bpm: number, depth = 0.5): Stem {
    return this.append({ type: 'pump', bpm, depth });
  }
  sidechain(source: Stem | DeckStem, depth = 0.5): Stem {
    return this.append({ type: 'sidechain', source: source.name, depth });
  }

  // --- Time / pitch ---
  speed(value: number): Stem {
    return this.append({ type: 'speed', value });
  }
  pitch(semitones: number): Stem {
    return this.append({ type: 'pitch', semitones });
  }
  rev(): Stem {
    return this.append({ type: 'rev' });
  }
  slice(n: number): Stem {
    return this.append({ type: 'slice', n });
  }
  shuffle(): Stem {
    return this.append({ type: 'shuffle' });
  }
  stutter(n: number): Stem {
    return this.append({ type: 'stutter', n });
  }
  loop(startBars: number, endBars: number): Stem {
    return this.append({ type: 'loop', startBars, endBars });
  }

  // --- Conditionals ---
  every(n: number, fn: (s: Stem) => Stem): Stem {
    const sub = fn(new Stem(this.deck, this.name));
    return this.append({ type: 'every', n, ops: sub.ops });
  }
  sometimes(p: number, fn: (s: Stem) => Stem): Stem {
    const sub = fn(new Stem(this.deck, this.name));
    return this.append({ type: 'sometimes', p, ops: sub.ops });
  }
  when(cond: boolean | (() => boolean), fn: (s: Stem) => Stem): Stem {
    const c = typeof cond === 'function' ? !!cond() : !!cond;
    const sub = fn(new Stem(this.deck, this.name));
    return this.append({ type: 'when', cond: c, ops: sub.ops });
  }
}

// --------------------------------------------------------------------------
// Mutable DeckStem
// --------------------------------------------------------------------------

/** The "drums" / "vocals" / etc. identifiers the DSL injects into user code.
 *  Holds an immutable inner Stem and overwrites it on every method call so
 *  `drums.lowpass(1200).bitcrush(8)` reads naturally.
 *
 *  Every DeckStem belongs to a specific deck (`a` or `b`). The bare
 *  `vocals`/`drums`/`bass`/`other` identifiers point at deck A by default; the
 *  user can also write `a.drums` or `b.drums` explicitly. */
export class DeckStem {
  private inner: Stem;

  constructor(public readonly deck: DeckKey, public readonly name: StemName) {
    this.inner = new Stem(deck, name);
  }

  /** Snapshot the current op chain. Called by the evaluator after user code
   *  runs, to build the graph spec. */
  getOps(): readonly StemOp[] {
    return this.inner.ops;
  }

  /** Reset the chain to empty. Called before every fresh evaluation. */
  reset(): void {
    this.inner = new Stem(this.deck, this.name);
  }

  // ---- Each method mutates inner and returns `this` for chaining. ----

  // --- Mix ---
  gain(v: number): this {
    this.inner = this.inner.gain(v);
    return this;
  }
  mute(): this {
    this.inner = this.inner.mute();
    return this;
  }
  solo(): this {
    this.inner = this.inner.solo();
    return this;
  }

  // --- Filter ---
  lowpass(hz: number): this {
    this.inner = this.inner.lowpass(hz);
    return this;
  }
  highpass(hz: number): this {
    this.inner = this.inner.highpass(hz);
    return this;
  }
  bandpass(low: number, high: number): this {
    this.inner = this.inner.bandpass(low, high);
    return this;
  }

  // --- Effects ---
  reverb(amount: number): this {
    this.inner = this.inner.reverb(amount);
    return this;
  }
  delay(beats: number, feedback = 0.3): this {
    this.inner = this.inner.delay(beats, feedback);
    return this;
  }
  bitcrush(bits: number): this {
    this.inner = this.inner.bitcrush(bits);
    return this;
  }
  distort(amount: number): this {
    this.inner = this.inner.distort(amount);
    return this;
  }
  pan(pos: number): this {
    this.inner = this.inner.pan(pos);
    return this;
  }
  pump(bpm: number, depth = 0.5): this {
    this.inner = this.inner.pump(bpm, depth);
    return this;
  }
  sidechain(source: Stem | DeckStem, depth = 0.5): this {
    this.inner = this.inner.sidechain(source, depth);
    return this;
  }

  // --- Time / pitch ---
  speed(value: number): this {
    this.inner = this.inner.speed(value);
    return this;
  }
  pitch(semitones: number): this {
    this.inner = this.inner.pitch(semitones);
    return this;
  }
  rev(): this {
    this.inner = this.inner.rev();
    return this;
  }
  slice(n: number): this {
    this.inner = this.inner.slice(n);
    return this;
  }
  shuffle(): this {
    this.inner = this.inner.shuffle();
    return this;
  }
  stutter(n: number): this {
    this.inner = this.inner.stutter(n);
    return this;
  }
  loop(startBars: number, endBars: number): this {
    this.inner = this.inner.loop(startBars, endBars);
    return this;
  }

  // --- Conditionals ---
  every(n: number, fn: (s: Stem) => Stem): this {
    this.inner = this.inner.every(n, fn);
    return this;
  }
  sometimes(p: number, fn: (s: Stem) => Stem): this {
    this.inner = this.inner.sometimes(p, fn);
    return this;
  }
  when(cond: boolean | (() => boolean), fn: (s: Stem) => Stem): this {
    this.inner = this.inner.when(cond, fn);
    return this;
  }
}
