// evaluator.ts — the `new Function(...)` sandbox.
//
// Per-evaluation flow:
//   1. Reset the eight DeckStems (4 per deck × 2 decks).
//   2. Build a fresh EvalContext object that the cross-deck verbs mutate as
//      they run — mix() pushes routes, transition() pushes events,
//      b.sync(a) pushes a deck op, etc.
//   3. Compile the user code with `new Function(...)`.
//   4. Run the body with all globals + verbs (the verbs are closures that
//      reference the EvalContext).
//   5. Snapshot the contents of the EvalContext + the DeckStems into a
//      GraphSpec and return it.
//
// The evaluator is intentionally stateless across calls — every Ctrl+S rebuilds
// the spec from scratch. That keeps "current truth = code" simple to reason
// about: there's no hidden state that survives a re-eval.

import type {
  DeckOp,
  GraphSpec,
  MixRoute,
  ScheduledEvent,
  StemChains,
} from '../audio/graph';
import { DeckStem } from '../audio/stem';
import { DECK_KEYS, STEM_NAMES, type DeckKey, type StemName } from '../audio/stems';

import {
  GLOBAL_PARAM_NAMES,
  bars,
  beats,
  fall,
  rise,
  sweep,
  type AutoMixFn,
  type DeckHandle,
  type Globals,
  type MixFn,
  type SwapFn,
  type TransitionBuilder,
  type TransitionFn,
  type XfadeFn,
} from './globals';

// --------------------------------------------------------------------------
// Module-level deck stems
//
// Eight DeckStems live for the lifetime of the page. Each Ctrl+S resets their
// op chains; the references themselves never change so the user's mental
// model of "drums is drums" stays stable.
// --------------------------------------------------------------------------

const deckStems: Record<DeckKey, Record<StemName, DeckStem>> = {
  a: {
    vocals: new DeckStem('a', 'vocals'),
    drums: new DeckStem('a', 'drums'),
    bass: new DeckStem('a', 'bass'),
    other: new DeckStem('a', 'other'),
  },
  b: {
    vocals: new DeckStem('b', 'vocals'),
    drums: new DeckStem('b', 'drums'),
    bass: new DeckStem('b', 'bass'),
    other: new DeckStem('b', 'other'),
  },
};

export function getDeckStem(deck: DeckKey, name: StemName): DeckStem {
  return deckStems[deck][name];
}

// --------------------------------------------------------------------------
// Per-evaluation mutable scratchpad
// --------------------------------------------------------------------------

type EvalContext = {
  /** BPM of each deck at evaluation time; used so b.sync(a) can record the
   *  exact target BPM into a deck op. null for decks that aren't loaded. */
  bpms: Record<DeckKey, number | null>;
  /** Which decks are actually loaded right now. Cross-deck verbs and the
   *  DeckHandle.sync method consult this to know whether to record an op
   *  or silently no-op (the latter when a referenced deck is missing). */
  loaded: Record<DeckKey, boolean>;
  deckOps: Record<DeckKey, DeckOp[]>;
  mixRoutes: MixRoute[] | null;
  events: ScheduledEvent[];
};

// --------------------------------------------------------------------------
// Public types
// --------------------------------------------------------------------------

export type EvalResult =
  | { ok: true; spec: GraphSpec }
  | { ok: false; error: { message: string; line?: number; column?: number } };

export type EvalInput = {
  code: string;
  /** Current per-deck BPM, so b.sync(a) can resolve `a.bpm` at eval time.
   *  Pass null for any deck that isn't loaded. */
  bpms: Record<DeckKey, number | null>;
  /** Which decks are loaded right now. Used to determine if b is null or a
   *  real DeckHandle in the injected globals. */
  loaded: Record<DeckKey, boolean>;
};

export function evaluate(input: EvalInput): EvalResult {
  for (const d of DECK_KEYS)
    for (const s of STEM_NAMES) deckStems[d][s].reset();

  const ctx: EvalContext = {
    bpms: { ...input.bpms },
    loaded: { ...input.loaded },
    deckOps: { a: [], b: [] },
    mixRoutes: null,
    events: [],
  };

  let body: (...args: unknown[]) => unknown;
  try {
    // eslint-disable-next-line @typescript-eslint/no-implied-eval, no-new-func
    body = new Function(...GLOBAL_PARAM_NAMES, input.code) as (
      ...args: unknown[]
    ) => unknown;
  } catch (e) {
    return { ok: false, error: formatError(e, 'compile') };
  }

  // Both handles always exist — when the underlying deck isn't loaded the
  // handle's methods just no-op so the user's code can mention `b` (or `a`)
  // without throwing. The engine independently skips ops for unloaded decks.
  const a = makeDeckHandle('a', ctx);
  const b = makeDeckHandle('b', ctx);

  const globals: Globals = {
    vocals: deckStems.a.vocals,
    drums: deckStems.a.drums,
    bass: deckStems.a.bass,
    other: deckStems.a.other,
    a,
    b,
    transition: makeTransition(ctx),
    mix: makeMix(ctx),
    xfade: makeXfade(ctx),
    swap: makeSwap(ctx),
    autoMix: makeAutoMix(ctx),
    bars,
    beats,
    rise,
    fall,
    sweep,
  };
  const args = GLOBAL_PARAM_NAMES.map((n) => globals[n]);

  try {
    body(...args);
  } catch (e) {
    return { ok: false, error: formatError(e, 'runtime') };
  }

  const spec: GraphSpec = {
    decks: {
      a: { stems: snapshotStems('a'), ops: ctx.deckOps.a },
      b: { stems: snapshotStems('b'), ops: ctx.deckOps.b },
    },
    mix: ctx.mixRoutes,
    events: ctx.events,
  };
  return { ok: true, spec };
}

function snapshotStems(deck: DeckKey): StemChains {
  return {
    vocals: deckStems[deck].vocals.getOps(),
    drums: deckStems[deck].drums.getOps(),
    bass: deckStems[deck].bass.getOps(),
    other: deckStems[deck].other.getOps(),
  };
}

// --------------------------------------------------------------------------
// Deck handles (a / b) — wrap the four DeckStems for one deck plus sync()
// --------------------------------------------------------------------------

function makeDeckHandle(deck: DeckKey, ctx: EvalContext): DeckHandle {
  const stems = deckStems[deck];
  const handle: DeckHandle = {
    key: deck,
    vocals: stems.vocals,
    drums: stems.drums,
    bass: stems.bass,
    other: stems.other,
    sync(other) {
      // Silently no-op rather than throw when either end of the sync isn't
      // loaded. This lets `b.sync(a)` sit in saved code while only one deck
      // is loaded — the op activates automatically once both are present.
      if (!ctx.loaded[deck] || !ctx.loaded[other.key]) return handle;
      const otherBpm = ctx.bpms[other.key];
      if (otherBpm == null) return handle;
      ctx.deckOps[deck].push({ type: 'sync', targetBpm: otherBpm });
      return handle;
    },
  };
  return handle;
}

// --------------------------------------------------------------------------
// Cross-deck verbs (closures over EvalContext)
// --------------------------------------------------------------------------

function makeMix(ctx: EvalContext): MixFn {
  return (...stems) => {
    // Initialize an explicit (possibly empty) route list so the engine knows
    // the user wants mix-controlled routing and not the implicit default.
    if (ctx.mixRoutes === null) ctx.mixRoutes = [];
    for (const stem of stems) {
      if (!stem || typeof stem !== 'object' || !('name' in stem)) {
        throw new Error(
          'mix(): every argument must be a stem (e.g. a.drums or b.vocals)',
        );
      }
      // Drop stems whose deck isn't loaded — they'd route to nothing anyway.
      if (!ctx.loaded[stem.deck]) continue;
      ctx.mixRoutes.push({ deck: stem.deck, stem: stem.name });
    }
  };
}

function makeXfade(ctx: EvalContext): XfadeFn {
  return (from, to, barsArg) => {
    if (!canPair(ctx, from, to)) return;
    ctx.events.push({
      type: 'xfade',
      from: from.key,
      to: to.key,
      bars: Math.max(0, barsArg || 0),
    });
  };
}

function makeSwap(ctx: EvalContext): SwapFn {
  return (from, to, stemName) => {
    if (!canPair(ctx, from, to)) return;
    if (!(STEM_NAMES as readonly string[]).includes(stemName)) {
      throw new Error(`swap(): unknown stem "${stemName}"`);
    }
    ctx.events.push({ type: 'swap', from: from.key, to: to.key, stem: stemName });
  };
}

function makeTransition(ctx: EvalContext): TransitionFn {
  return (from, to, barsArg) => {
    // When either deck is missing we still need to return a no-op builder so
    // chained `.at(...)` calls don't crash with "Cannot read properties of
    // undefined". The recorded event simply never gets pushed.
    if (!canPair(ctx, from, to)) return makeNoopTransitionBuilder();
    const event = {
      type: 'transition' as const,
      from: from.key,
      to: to.key,
      bars: Math.max(0, barsArg || 0),
      ats: [] as Array<{ atBars: number; stem: StemName }>,
    };
    ctx.events.push(event);

    const builder: TransitionBuilder = {
      at(atBars, opts) {
        if (!(STEM_NAMES as readonly string[]).includes(opts.swap)) {
          throw new Error(`transition.at(): unknown stem "${opts.swap}"`);
        }
        event.ats.push({ atBars, stem: opts.swap });
        return builder;
      },
    };
    return builder;
  };
}

function makeAutoMix(ctx: EvalContext): AutoMixFn {
  return (from, to) => {
    if (!canPair(ctx, from, to)) return;
    ctx.events.push({
      type: 'transition',
      from: from.key,
      to: to.key,
      bars: 16,
      ats: [
        { atBars: 2, stem: 'drums' },
        { atBars: 6, stem: 'bass' },
        { atBars: 10, stem: 'other' },
        { atBars: 14, stem: 'vocals' },
      ],
    });
  };
}

/** Can this cross-deck verb actually do anything right now?
 *
 *  Returns false (so the verb should silently no-op) when either deck isn't
 *  loaded, or when both arguments refer to the same deck. The "same deck"
 *  case is still a user error — but throwing for it would surface even when
 *  both decks ARE loaded, so we keep that behavior loud. */
function canPair(ctx: EvalContext, from: DeckHandle, to: DeckHandle): boolean {
  if (!from || !to) return false;
  if (!ctx.loaded[from.key] || !ctx.loaded[to.key]) return false;
  if (from.key === to.key) {
    throw new Error(`from and to must be different decks`);
  }
  return true;
}

function makeNoopTransitionBuilder(): TransitionBuilder {
  const builder: TransitionBuilder = {
    at() {
      return builder;
    },
  };
  return builder;
}

// --------------------------------------------------------------------------
// Error formatting
// --------------------------------------------------------------------------

function formatError(
  e: unknown,
  phase: 'compile' | 'runtime',
): { message: string; line?: number; column?: number } {
  if (e instanceof Error) {
    const m = /<anonymous>:(\d+):(\d+)/.exec(e.stack ?? '');
    if (m) {
      const line = Math.max(1, parseInt(m[1], 10) - 2);
      return {
        message: `${phase} error: ${e.message}`,
        line,
        column: parseInt(m[2], 10),
      };
    }
    return { message: `${phase} error: ${e.message}` };
  }
  return { message: `${phase} error: ${String(e)}` };
}
