// engine.ts — two-deck audio engine.
//
// Week 4 contract:
//   - Up to two decks (`a` and `b`) live concurrently, each with independent
//     transport (play/pause/seek) and its own playbackRate (set by `sync`).
//   - Per stem per deck, the topology is:
//       source ─▶ chain ─▶ sliderGain ─▶ mixBusGain ─▶ deckMaster ─▶ master
//     * source: fresh AudioBufferSourceNode on every play/seek (Web Audio
//       sources are one-shot).
//     * chain: rebuilt on every applyGraph if the op list changed; 20 ms
//       crossfade between old and new keeps re-eval silent.
//     * sliderGain: the user-facing volume slider for that stem.
//     * mixBusGain: the "is this stem in the final mix?" gate. Driven by
//       `mix(...)` in user code; defaults to 1 for every stem (so the
//       unconfigured deck plays all four stems, just like Week 3).
//     * deckMaster: the deck-level gain, used by xfade and transition events
//       to fade an entire deck in or out as a unit.
//   - applyGraph diffs the new spec against the current one and only rebuilds
//     what changed (chains, mix gains, sync rate, scheduled events).
//
// All AudioParam changes go through cancelScheduledValues + setValueAtTime
// pairs to avoid clicks from competing ramps. setTimeout cleanup runs after
// the crossfade settles so disposed nodes don't fight live ones during the
// fade window.

import {
  buildChain,
  disposeChain,
  emptyGraphSpec,
  resolveMixRoutes,
  resolveSoloMix,
  type Chain,
  type GraphSpec,
  type ScheduledEvent,
} from './graph';
import { DECK_KEYS, STEM_NAMES, type DeckKey, type StemName } from './stems';

const CROSSFADE_SECONDS = 0.02;
const SLIDER_RAMP_SECONDS = 0.01;
const MIXBUS_RAMP_SECONDS = 0.02;
const DISPOSE_GRACE_MS = 60; // > 1000 * CROSSFADE_SECONDS so ramps finish first

// --------------------------------------------------------------------------
// Per-deck state
// --------------------------------------------------------------------------

type LoadedDeck = {
  videoId: string;
  bpm: number;
  downbeatOffsetSec: number;
  duration: number;
  buffers: Record<StemName, AudioBuffer>;

  // Per-stem plumbing.
  sliderGains: Record<StemName, GainNode>;
  mixBusGains: Record<StemName, GainNode>;
  chains: Record<StemName, Chain>;

  // Deck-level gain (for xfade / transition).
  master: GainNode;
  // A second deck-level gain owned by the crossfader. We keep it separate
  // from `master` so xfade() events and the crossfader don't fight over the
  // same AudioParam — they multiply through the signal chain instead.
  crossfaderGain: GainNode;

  // Transport state (independent per deck).
  positionAtStart: number; // media time when sources last started
  ctxStartTime: number; // ctx.currentTime when sources last started
  playing: boolean;
  playbackRate: number; // 1 unless sync() retuned us

  // Active source nodes; null when paused. One per stem.
  sources: Record<StemName, AudioBufferSourceNode> | null;
};

type StemSliderState = { volume: number; muted: boolean };

// --------------------------------------------------------------------------
// Engine
// --------------------------------------------------------------------------

class AudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private decks: Record<DeckKey, LoadedDeck | null> = { a: null, b: null };

  private positionListeners: Record<DeckKey, Set<(t: number) => void>> = {
    a: new Set(),
    b: new Set(),
  };
  private rafHandle: number | null = null;

  // Last applied spec — used by applyGraph to diff and skip no-op rebuilds.
  private currentSpec: GraphSpec = emptyGraphSpec();

  // Slider state per deck per stem, persisted across loads so the slider
  // positions stick when the user swaps tracks within the same deck.
  private stemSliders: Record<DeckKey, Record<StemName, StemSliderState>> = {
    a: emptyStemSliders(),
    b: emptyStemSliders(),
  };

  // setTimeout handles for currently in-flight scheduled events. We track
  // them so a new applyGraph can cancel earlier events that haven't fired
  // yet (otherwise a stale transition would keep swapping under the user).
  private pendingEventTimers: ReturnType<typeof setTimeout>[] = [];

  // Crossfader, -1 (full A) to +1 (full B). Defaults to 0 (equal mix).
  // Stored on the engine (not the deck) because it controls both decks
  // together and survives single-deck unloads.
  private crossfader = 0;

  // --------------------------------------------------------------------- //
  // Context lifecycle
  // --------------------------------------------------------------------- //

  /** Lazy AudioContext init. Must be called from a user gesture per browser
   *  autoplay rules — we trigger it on the first play() click. */
  private async ensureCtx(): Promise<AudioContext> {
    if (!this.ctx) {
      const Ctor: typeof AudioContext =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;
      this.ctx = new Ctor();
      this.master = this.ctx.createGain();
      this.master.gain.value = 1;
      this.master.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }
    return this.ctx;
  }

  // --------------------------------------------------------------------- //
  // Loading
  // --------------------------------------------------------------------- //

  /** Fetch + decode the four .opus stems for `videoId` into the given deck.
   *  Replaces whatever was previously loaded in that deck. */
  async loadDeck(
    deckKey: DeckKey,
    videoId: string,
    bpm: number,
    downbeatOffsetSec = 0,
  ): Promise<{ duration: number }> {
    const ctx = await this.ensureCtx();
    this.unloadDeck(deckKey);

    const buffers = {} as Record<StemName, AudioBuffer>;
    await Promise.all(
      STEM_NAMES.map(async (stem) => {
        const url = `/tracks/${videoId}/${stem}.opus`;
        const res = await fetch(url);
        if (!res.ok) {
          throw new Error(`failed to fetch ${stem}.opus: ${res.status}`);
        }
        const arrayBuffer = await res.arrayBuffer();
        buffers[stem] = await ctx.decodeAudioData(arrayBuffer);
      }),
    );

    // Deck-level master and crossfader gain. Topology:
    //   sliderGain → mixBusGain → master → crossfaderGain → engine.master
    // master is driven by xfade / transition events; crossfaderGain is
    // driven by setCrossfader. They multiply through the signal so a user
    // running an xfade and a manual crossfader at the same time still
    // produces sensible audio.
    const master = ctx.createGain();
    master.gain.value = 1;
    const crossfaderGain = ctx.createGain();
    crossfaderGain.gain.value = crossfaderGainForDeck(deckKey, this.crossfader);
    master.connect(crossfaderGain);
    crossfaderGain.connect(this.master!);

    const sliderGains = {} as Record<StemName, GainNode>;
    const mixBusGains = {} as Record<StemName, GainNode>;
    const chains = {} as Record<StemName, Chain>;
    for (const stem of STEM_NAMES) {
      const { volume, muted } = this.stemSliders[deckKey][stem];

      const slider = ctx.createGain();
      slider.gain.value = muted ? 0 : volume;

      const bus = ctx.createGain();
      // Default to 1: any deck with no explicit mix() call plays all stems.
      bus.gain.value = 1;

      const chain = buildChain({ ctx, bpm }, []);

      chain.output.connect(slider);
      slider.connect(bus);
      bus.connect(master);

      sliderGains[stem] = slider;
      mixBusGains[stem] = bus;
      chains[stem] = chain;
    }

    const duration = buffers.vocals.duration;

    this.decks[deckKey] = {
      videoId,
      bpm,
      downbeatOffsetSec,
      duration,
      buffers,
      sliderGains,
      mixBusGains,
      chains,
      master,
      crossfaderGain,
      positionAtStart: 0,
      ctxStartTime: 0,
      playing: false,
      playbackRate: 1,
      sources: null,
    };

    // The freshly built chains are passthrough; align currentSpec for this
    // deck so a follow-up applyGraph diff doesn't try to "preserve" stale
    // ops from a previous load.
    this.currentSpec = {
      ...this.currentSpec,
      decks: {
        ...this.currentSpec.decks,
        [deckKey]: { stems: emptyDeckStems(), ops: [] },
      },
    };

    // Re-apply whatever spec is current so the new deck's mix-bus gains pick
    // up the existing routing immediately (e.g. if the user already had a
    // `mix(a.X)` declaration that B should now respect).
    this.applyGraph(this.currentSpec);

    return { duration };
  }

  /** Stop and tear down one deck. The other deck (if any) keeps playing. */
  unloadDeck(deckKey: DeckKey): void {
    const deck = this.decks[deckKey];
    if (!deck) return;
    this.stopSourcesFor(deckKey);
    for (const stem of STEM_NAMES) {
      disposeChain(deck.chains[stem]);
      try {
        deck.sliderGains[stem].disconnect();
      } catch {
        /* already disconnected */
      }
      try {
        deck.mixBusGains[stem].disconnect();
      } catch {
        /* */
      }
    }
    try {
      deck.master.disconnect();
    } catch {
      /* */
    }
    try {
      deck.crossfaderGain.disconnect();
    } catch {
      /* */
    }
    this.decks[deckKey] = null;
    this.maybeStopTick();
  }

  /** Tear everything down. Used by the store's hard reset. */
  unloadAll(): void {
    for (const d of DECK_KEYS) this.unloadDeck(d);
    this.currentSpec = emptyGraphSpec();
    this.cancelPendingEvents();
  }

  // --------------------------------------------------------------------- //
  // Transport — per deck
  // --------------------------------------------------------------------- //

  async playDeck(deckKey: DeckKey): Promise<void> {
    const ctx = await this.ensureCtx();
    this.startDeckAt(deckKey, ctx.currentTime + 0.05);
  }

  /** Start every loaded, not-already-playing deck at the same AudioContext
   *  timestamp. Use this instead of clicking the per-deck buttons in sequence
   *  when sample-accurate alignment matters. The 80 ms lookahead is large
   *  enough that scheduling overhead stays well below the scheduling window
   *  even on slower devices. */
  async playBothInSync(): Promise<void> {
    const ctx = await this.ensureCtx();
    const startAt = ctx.currentTime + 0.08;
    for (const d of DECK_KEYS) {
      const deck = this.decks[d];
      if (!deck || deck.playing) continue;
      this.startDeckAt(d, startAt);
    }
  }

  /** Pause every currently-playing deck. Each deck's positionAtStart is
   *  captured at the exact pause moment so a follow-up playBothInSync
   *  resumes both decks at their respective positions. */
  pauseAll(): void {
    for (const d of DECK_KEYS) {
      if (this.decks[d]?.playing) this.pauseDeck(d);
    }
  }

  private startDeckAt(deckKey: DeckKey, startAt: number): void {
    const deck = this.decks[deckKey];
    if (!deck || deck.playing) return;
    const offset = deck.positionAtStart;
    const sources = {} as Record<StemName, AudioBufferSourceNode>;
    for (const stem of STEM_NAMES) {
      const src = deck.buffers[stem]
        ? this.ctx!.createBufferSource()
        : null;
      if (!src) continue;
      src.buffer = deck.buffers[stem];
      src.playbackRate.value = deck.playbackRate;
      src.connect(deck.chains[stem].input);
      src.start(startAt, offset);
      sources[stem] = src;
    }
    deck.sources = sources;
    deck.ctxStartTime = startAt;
    deck.playing = true;
    this.startTick();

    sources.vocals.onended = () => {
      if (deck.sources !== sources) return;
      deck.positionAtStart = deck.duration;
      this.stopSourcesFor(deckKey);
      deck.playing = false;
      this.maybeStopTick();
      this.emitPosition(deckKey, deck.positionAtStart);
    };
  }

  pauseDeck(deckKey: DeckKey): void {
    const deck = this.decks[deckKey];
    if (!deck || !deck.playing || !this.ctx) return;
    const elapsed = this.ctx.currentTime - deck.ctxStartTime;
    deck.positionAtStart = Math.min(
      deck.positionAtStart + elapsed * deck.playbackRate,
      deck.duration,
    );
    this.stopSourcesFor(deckKey);
    deck.playing = false;
    this.maybeStopTick();
    this.emitPosition(deckKey, deck.positionAtStart);
  }

  seekDeck(deckKey: DeckKey, seconds: number): void {
    const deck = this.decks[deckKey];
    if (!deck) return;
    const clamped = Math.max(0, Math.min(deck.duration, seconds));
    const wasPlaying = deck.playing;
    if (wasPlaying) {
      this.stopSourcesFor(deckKey);
      deck.playing = false;
    }
    deck.positionAtStart = clamped;
    this.emitPosition(deckKey, clamped);
    if (wasPlaying) void this.playDeck(deckKey);
  }

  isDeckPlaying(deckKey: DeckKey): boolean {
    return this.decks[deckKey]?.playing ?? false;
  }

  getDeckPosition(deckKey: DeckKey): number {
    const deck = this.decks[deckKey];
    if (!deck) return 0;
    if (!deck.playing || !this.ctx) return deck.positionAtStart;
    const elapsed = this.ctx.currentTime - deck.ctxStartTime;
    return Math.min(
      deck.positionAtStart + elapsed * deck.playbackRate,
      deck.duration,
    );
  }

  getDeckDuration(deckKey: DeckKey): number {
    return this.decks[deckKey]?.duration ?? 0;
  }

  getDeckBpm(deckKey: DeckKey): number {
    return this.decks[deckKey]?.bpm ?? 120;
  }

  /** Current playbackRate for the deck. 1 by default; modified by sync(). */
  getDeckPlaybackRate(deckKey: DeckKey): number {
    return this.decks[deckKey]?.playbackRate ?? 1;
  }

  isDeckLoaded(deckKey: DeckKey): boolean {
    return this.decks[deckKey] !== null;
  }

  // --------------------------------------------------------------------- //
  // Crossfader — single scalar that scales deck A's vs deck B's output.
  // --------------------------------------------------------------------- //

  /** Set the crossfader position. -1 = full A, 0 = balanced, +1 = full B.
   *  Uses an equal-power (-3 dB at centre) curve so the perceived total
   *  loudness stays roughly constant as the user sweeps. */
  setCrossfader(value: number): void {
    const clamped = Math.max(-1, Math.min(1, value));
    this.crossfader = clamped;
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    for (const d of DECK_KEYS) {
      const deck = this.decks[d];
      if (!deck) continue;
      const target = crossfaderGainForDeck(d, clamped);
      const p = deck.crossfaderGain.gain;
      p.cancelScheduledValues(now);
      p.setValueAtTime(p.value, now);
      // Short ramp keeps fast keyboard nudges click-free even at high update
      // rates (60 Hz). Anything below ~5 ms starts to artifact on some
      // browsers; 10 ms is the sweet spot.
      p.linearRampToValueAtTime(target, now + 0.01);
    }
  }

  getCrossfader(): number {
    return this.crossfader;
  }

  // --------------------------------------------------------------------- //
  // Mixing (slider-side)
  // --------------------------------------------------------------------- //

  setStemVolume(deckKey: DeckKey, stem: StemName, volume: number): void {
    const clamped = Math.max(0, Math.min(1, volume));
    this.stemSliders[deckKey][stem].volume = clamped;
    this.applySliderGain(deckKey, stem);
  }

  setStemMuted(deckKey: DeckKey, stem: StemName, muted: boolean): void {
    this.stemSliders[deckKey][stem].muted = muted;
    this.applySliderGain(deckKey, stem);
  }

  private applySliderGain(deckKey: DeckKey, stem: StemName): void {
    const deck = this.decks[deckKey];
    if (!deck || !this.ctx) return;
    const { volume, muted } = this.stemSliders[deckKey][stem];
    const target = muted ? 0 : volume;
    const now = this.ctx.currentTime;
    const param = deck.sliderGains[stem].gain;
    param.cancelScheduledValues(now);
    param.setValueAtTime(param.value, now);
    param.linearRampToValueAtTime(target, now + SLIDER_RAMP_SECONDS);
  }

  // --------------------------------------------------------------------- //
  // Graph application — the heart of the engine
  // --------------------------------------------------------------------- //

  /** Apply a fresh GraphSpec, crossfading any changed stem chains in or out
   *  over CROSSFADE_SECONDS. Routes mix-bus gains, applies deck ops (sync),
   *  and schedules cross-deck events (xfade / swap / transition).
   *
   *  Safe to call before any deck loads — the spec is stashed and re-applied
   *  by loadDeck when a deck arrives. */
  applyGraph(spec: GraphSpec): void {
    if (!this.ctx) {
      this.currentSpec = spec;
      return;
    }
    const ctx = this.ctx;

    // Pending events from a previous transition() call: cancel before we
    // schedule the new batch. If the user re-evaluates while a transition
    // was unfolding, they want the new transition to take over cleanly.
    this.cancelPendingEvents();

    for (const deckKey of DECK_KEYS) {
      const deck = this.decks[deckKey];
      if (!deck) continue;
      this.applyDeckChains(deckKey, deck, spec, ctx);
      this.applyDeckOps(deckKey, deck, spec.decks[deckKey].ops, ctx);
    }

    this.applyMixRoutes(spec, ctx);
    this.scheduleEvents(spec.events, ctx);

    this.currentSpec = spec;
  }

  /** Reset the spec to passthrough — every stem plays clean, mix is default,
   *  no events pending. Used when the user clears the editor. */
  clearGraph(): void {
    this.applyGraph(emptyGraphSpec());
  }

  // ----------------- chain rebuild + crossfade ----------------- //

  private applyDeckChains(
    deckKey: DeckKey,
    deck: LoadedDeck,
    spec: GraphSpec,
    ctx: AudioContext,
  ): void {
    const buildCtx = { ctx, bpm: deck.bpm };
    const newChains = {} as Record<StemName, Chain>;
    for (const stem of STEM_NAMES) {
      const oldOps = this.currentSpec.decks[deckKey].stems[stem];
      const nextOps = spec.decks[deckKey].stems[stem];

      if (sameOps(oldOps, nextOps)) {
        newChains[stem] = deck.chains[stem];
        continue;
      }

      const oldChain = deck.chains[stem];
      const newChain = buildChain(buildCtx, nextOps);
      newChain.output.connect(deck.sliderGains[stem]);

      if (deck.sources) {
        deck.sources[stem].connect(newChain.input);
      }

      const now = ctx.currentTime;
      newChain.output.gain.cancelScheduledValues(now);
      newChain.output.gain.setValueAtTime(0, now);
      newChain.output.gain.linearRampToValueAtTime(1, now + CROSSFADE_SECONDS);

      const oldOut = oldChain.output.gain;
      oldOut.cancelScheduledValues(now);
      oldOut.setValueAtTime(oldOut.value, now);
      oldOut.linearRampToValueAtTime(0, now + CROSSFADE_SECONDS);

      const capturedOld = oldChain;
      const capturedSources = deck.sources;
      setTimeout(() => {
        if (capturedSources) {
          try {
            capturedSources[stem].disconnect(capturedOld.input);
          } catch {
            /* */
          }
        }
        disposeChain(capturedOld);
      }, DISPOSE_GRACE_MS);

      newChains[stem] = newChain;
    }
    deck.chains = newChains;
    resolveSoloMix(ctx, newChains);
  }

  // ----------------- deck ops (sync) ----------------- //

  private applyDeckOps(
    deckKey: DeckKey,
    deck: LoadedDeck,
    ops: readonly { type: 'sync'; targetBpm: number }[],
    ctx: AudioContext,
  ): void {
    // Default to rate 1; the latest sync wins if multiple are declared.
    let targetRate = 1;
    for (const op of ops) {
      if (op.type === 'sync') {
        const r = op.targetBpm / deck.bpm;
        // Clamp to avoid pathological values that would chipmunk audio into
        // unrecognisability. 0.5×–2× covers any musically sensible range.
        targetRate = Math.max(0.5, Math.min(2, r));
      }
    }
    if (Math.abs(targetRate - deck.playbackRate) < 1e-4) return;

    // Update transport bookkeeping so getDeckPosition stays continuous when
    // the rate changes mid-play.
    if (deck.playing) {
      const elapsed = ctx.currentTime - deck.ctxStartTime;
      deck.positionAtStart += elapsed * deck.playbackRate;
      deck.ctxStartTime = ctx.currentTime;
    }
    deck.playbackRate = targetRate;
    if (deck.sources) {
      for (const stem of STEM_NAMES) {
        deck.sources[stem].playbackRate.setValueAtTime(
          targetRate,
          ctx.currentTime,
        );
      }
    }
    this.emitPosition(deckKey, this.getDeckPosition(deckKey));
  }

  // ----------------- mix routing ----------------- //

  private applyMixRoutes(spec: GraphSpec, ctx: AudioContext): void {
    const loaded = new Set<DeckKey>();
    for (const d of DECK_KEYS) if (this.decks[d]) loaded.add(d);

    const gains = resolveMixRoutes(spec, loaded);
    const now = ctx.currentTime;
    for (const d of DECK_KEYS) {
      const deck = this.decks[d];
      if (!deck) continue;
      for (const s of STEM_NAMES) {
        const param = deck.mixBusGains[s].gain;
        param.cancelScheduledValues(now);
        param.setValueAtTime(param.value, now);
        param.linearRampToValueAtTime(gains[d][s], now + MIXBUS_RAMP_SECONDS);
      }
    }

    // xfade overrides deck-master gain; if no xfade event is active, leave
    // both deck masters at unity so the mix-bus gains alone control routing.
    const hasXfade = spec.events.some((e) => e.type === 'xfade');
    if (!hasXfade) {
      for (const d of DECK_KEYS) {
        const deck = this.decks[d];
        if (!deck) continue;
        const p = deck.master.gain;
        p.cancelScheduledValues(now);
        p.setValueAtTime(p.value, now);
        p.linearRampToValueAtTime(1, now + MIXBUS_RAMP_SECONDS);
      }
    }
  }

  // ----------------- scheduled events ----------------- //

  private scheduleEvents(
    events: readonly ScheduledEvent[],
    ctx: AudioContext,
  ): void {
    const now = ctx.currentTime;
    for (const ev of events) {
      if (ev.type === 'xfade') this.scheduleXfade(ev, now);
      else if (ev.type === 'swap') this.scheduleSwap(ev, now);
      else this.scheduleTransition(ev, now, ctx);
    }
  }

  private scheduleXfade(
    ev: Extract<ScheduledEvent, { type: 'xfade' }>,
    now: number,
  ): void {
    const fromDeck = this.decks[ev.from];
    const toDeck = this.decks[ev.to];
    if (!fromDeck || !toDeck) return;
    const dur = barsToSeconds(ev.bars, fromDeck.bpm);

    for (const [deck, fromVal, toVal] of [
      [fromDeck, 1, 0],
      [toDeck, 0, 1],
    ] as const) {
      const p = deck.master.gain;
      p.cancelScheduledValues(now);
      p.setValueAtTime(fromVal, now);
      p.linearRampToValueAtTime(toVal, now + dur);
    }
  }

  private scheduleSwap(
    ev: Extract<ScheduledEvent, { type: 'swap' }>,
    now: number,
  ): void {
    const fromDeck = this.decks[ev.from];
    const toDeck = this.decks[ev.to];
    if (!fromDeck || !toDeck) return;
    const rampTo = (deck: LoadedDeck, target: number) => {
      const p = deck.mixBusGains[ev.stem].gain;
      p.cancelScheduledValues(now);
      p.setValueAtTime(p.value, now);
      p.linearRampToValueAtTime(target, now + MIXBUS_RAMP_SECONDS);
    };
    rampTo(fromDeck, 0);
    rampTo(toDeck, 1);
  }

  private scheduleTransition(
    ev: Extract<ScheduledEvent, { type: 'transition' }>,
    now: number,
    ctx: AudioContext,
  ): void {
    const fromDeck = this.decks[ev.from];
    const toDeck = this.decks[ev.to];
    if (!fromDeck || !toDeck) return;
    const barSec = barsToSeconds(1, fromDeck.bpm);

    for (const at of ev.ats) {
      const delaySec = at.atBars * barSec;
      // Use AudioParam scheduling for the actual ramp (sample accurate) AND
      // a setTimeout to swap pointers / clean up if needed. The ramp does the
      // audible work; the timer is a marker only.
      const fireAt = now + delaySec;
      const rampTo = (deck: LoadedDeck, target: number) => {
        const p = deck.mixBusGains[at.stem].gain;
        p.cancelScheduledValues(fireAt);
        p.setValueAtTime(p.value, fireAt);
        p.linearRampToValueAtTime(target, fireAt + MIXBUS_RAMP_SECONDS);
      };
      rampTo(fromDeck, 0);
      rampTo(toDeck, 1);

      // Use a setTimeout against wall-clock for cleanup signalling so we can
      // cancel mid-transition if the user re-evaluates. The actual audio
      // ramp is already on the AudioContext clock — even if we never fire
      // this timer, the audio still moves.
      const wallMs = Math.max(0, (fireAt - ctx.currentTime) * 1000);
      this.pendingEventTimers.push(setTimeout(() => {}, wallMs));
    }
  }

  private cancelPendingEvents(): void {
    for (const t of this.pendingEventTimers) clearTimeout(t);
    this.pendingEventTimers = [];
  }

  // --------------------------------------------------------------------- //
  // Position broadcasting — one RAF loop, multiple subscribers per deck
  // --------------------------------------------------------------------- //

  onPosition(deckKey: DeckKey, cb: (t: number) => void): () => void {
    this.positionListeners[deckKey].add(cb);
    return () => {
      this.positionListeners[deckKey].delete(cb);
    };
  }

  private emitPosition(deckKey: DeckKey, t: number): void {
    for (const cb of this.positionListeners[deckKey]) cb(t);
  }

  private startTick(): void {
    if (this.rafHandle !== null) return;
    const tick = () => {
      for (const d of DECK_KEYS) {
        if (this.decks[d]) {
          this.emitPosition(d, this.getDeckPosition(d));
        }
      }
      this.rafHandle = requestAnimationFrame(tick);
    };
    tick();
  }

  private maybeStopTick(): void {
    const anyPlaying = DECK_KEYS.some((d) => this.decks[d]?.playing);
    if (!anyPlaying && this.rafHandle !== null) {
      cancelAnimationFrame(this.rafHandle);
      this.rafHandle = null;
    }
  }

  // --------------------------------------------------------------------- //
  // Internal helpers
  // --------------------------------------------------------------------- //

  private stopSourcesFor(deckKey: DeckKey): void {
    const deck = this.decks[deckKey];
    if (!deck || !deck.sources) return;
    for (const stem of STEM_NAMES) {
      const src = deck.sources[stem];
      try {
        src.onended = null;
        src.stop();
      } catch {
        /* already stopped */
      }
      try {
        src.disconnect();
      } catch {
        /* */
      }
    }
    deck.sources = null;
  }

  /** Read-only snapshot for the exporter so it can build an OfflineAudioContext
   *  with the same buffers, BPMs, and chains. */
  getDeckSnapshot(deckKey: DeckKey): LoadedDeckSnapshot | null {
    const deck = this.decks[deckKey];
    if (!deck) return null;
    return {
      bpm: deck.bpm,
      playbackRate: deck.playbackRate,
      buffers: deck.buffers,
      duration: deck.duration,
      position: this.getDeckPosition(deckKey),
      sliderGains: { ...this.stemSliders[deckKey] },
    };
  }

  getCurrentSpec(): GraphSpec {
    return this.currentSpec;
  }
}

export type LoadedDeckSnapshot = {
  bpm: number;
  playbackRate: number;
  buffers: Record<StemName, AudioBuffer>;
  duration: number;
  position: number;
  sliderGains: Record<StemName, StemSliderState>;
};

// --------------------------------------------------------------------------
// Helpers
// --------------------------------------------------------------------------

function emptyStemSliders(): Record<StemName, StemSliderState> {
  return {
    vocals: { volume: 1, muted: false },
    drums: { volume: 1, muted: false },
    bass: { volume: 1, muted: false },
    other: { volume: 1, muted: false },
  };
}

function emptyDeckStems(): Record<StemName, readonly never[]> {
  return { vocals: [], drums: [], bass: [], other: [] };
}

export function barsToSeconds(bars: number, bpm: number): number {
  return (bars * 4 * 60) / bpm;
}

/** Equal-power crossfader. cos(θ) / sin(θ) curve with θ in [0, π/2] so the
 *  sum of squared gains stays at 1 and perceived loudness is constant.
 *
 *  value=-1 → A=1, B=0    value=0 → A=B=√½ (-3 dB)    value=+1 → A=0, B=1 */
function crossfaderGainForDeck(deck: DeckKey, value: number): number {
  const theta = ((value + 1) * Math.PI) / 4;
  return deck === 'a' ? Math.cos(theta) : Math.sin(theta);
}

function sameOps(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!sameOp(a[i], b[i])) return false;
  }
  return true;
}

function sameOp(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    a === null ||
    b === null
  ) {
    return false;
  }
  const ka = Object.keys(a as Record<string, unknown>);
  const kb = Object.keys(b as Record<string, unknown>);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    const va = (a as Record<string, unknown>)[k];
    const vb = (b as Record<string, unknown>)[k];
    if (Array.isArray(va) && Array.isArray(vb)) {
      if (!sameOps(va, vb)) return false;
    } else if (va !== vb) {
      return false;
    }
  }
  return true;
}

export const audioEngine = new AudioEngine();
