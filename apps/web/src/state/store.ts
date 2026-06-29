// store.ts — Zustand app state for Week 4 (two-deck + persistence).
//
// The shape is fully per-deck for the things that can vary between decks
// (loading, deck info, stems, transport) and shared for the things that
// shouldn't (code, console messages, recentTracks).
//
// Audio playback still lives in the AudioEngine; this store only mirrors
// state for rendering and routes user intent to the engine.

import { create } from 'zustand';

import { audioEngine } from '../audio/engine';
import {
  exportToMp3,
  triggerDownload,
  type ExportRange,
} from '../audio/export';
import { extractTopLevelGain } from '../audio/graph';
import {
  DECK_KEYS,
  STEM_NAMES,
  type DeckKey,
  type StemName,
} from '../audio/stems';
import {
  getJob,
  getMeta,
  postProcess,
  type JobStatus,
  type TrackMeta,
} from '../api/client';
import { evaluate } from '../dsl/evaluator';

import {
  flushPersisted,
  loadPersisted,
  pushRecentTrack,
  savePersisted,
  type PersistedSession,
  type RecentTrack,
} from './persistence';

export type { RecentTrack };

// --------------------------------------------------------------------------
// Types
// --------------------------------------------------------------------------

export type LoadingState =
  | { kind: 'idle' }
  | { kind: 'submitting' }
  | {
      kind: 'processing';
      jobId: string;
      status: JobStatus;
      progress: number;
    }
  | { kind: 'loading-audio'; videoId: string }
  | { kind: 'error'; message: string };

export type DeckInfo = {
  videoId: string;
  title: string;
  artist: string | null;
  durationSeconds: number;
  bpm: number;
};

export type StemUiState = {
  volume: number;
  muted: boolean;
};

export type TransportState = {
  playing: boolean;
  position: number;
  duration: number;
  /** Mirrored from the engine; set by `b.sync(a)` etc. 1 = original tempo. */
  playbackRate: number;
};

export type ConsoleMessage = {
  kind: 'info' | 'error' | 'success';
  text: string;
  timestamp: number;
};

type PerDeck<T> = Record<DeckKey, T>;

export type AppState = {
  decks: PerDeck<DeckInfo | null>;
  stems: PerDeck<Record<StemName, StemUiState>>;
  loading: PerDeck<LoadingState>;
  transport: PerDeck<TransportState>;

  code: string;
  consoleMessages: ConsoleMessage[];

  /** Recently successfully-loaded tracks, surfaced in the Library dropdown
   *  on the visuals sidebar. Newest first, capped at 10 (see persistence). */
  recentTracks: RecentTrack[];
  /** A pending "resume last session?" prompt, shown once when the app boots.
   *  Cleared via dismissResumePrompt. */
  resumePrompt: PersistedSession | null;

  /** Crossfader, -1 (full A) to +1 (full B), 0 = balanced. */
  crossfader: number;

  // ----- URL pipeline ----- //
  loadUrl: (url: string, deck: DeckKey) => Promise<void>;
  cancelLoading: (deck: DeckKey) => void;
  unloadDeck: (deck: DeckKey) => void;
  /** Library-dropdown helper. Picks the first empty deck (A → B), loads
   *  the URL into it, or no-ops if both decks are full. Returns the deck
   *  that was loaded, or null if no deck was available. */
  loadFromLibrary: (url: string) => Promise<DeckKey | null>;

  // ----- Mixing ----- //
  setStemVolume: (deck: DeckKey, stem: StemName, volume: number) => void;
  /** Same as setStemVolume but does NOT rewrite any `.gain(N)` literal in
   *  the editor — used by the keyboard controller's per-frame nudges so the
   *  user's code doesn't churn 60×/second while they hold a key. */
  nudgeStemVolume: (deck: DeckKey, stem: StemName, volume: number) => void;
  toggleStemMute: (deck: DeckKey, stem: StemName) => void;
  setCrossfader: (value: number) => void;

  // ----- Transport ----- //
  play: (deck: DeckKey) => Promise<void>;
  pause: (deck: DeckKey) => void;
  seek: (deck: DeckKey, seconds: number) => void;
  /** Start every loaded, non-playing deck at the same AudioContext clock
   *  tick. Use this when sample-accurate two-deck alignment matters. */
  playBoth: () => Promise<void>;
  /** Pause every currently-playing deck. */
  pauseAll: () => void;

  // ----- Live coding ----- //
  setCode: (code: string) => void;
  evaluateCode: () => void;

  // ----- Export ----- //
  exportMp3: (range: ExportRange) => Promise<void>;
  exportState:
    | { kind: 'idle' }
    | { kind: 'rendering' }
    | { kind: 'error'; message: string };

  // ----- Persistence ----- //
  dismissResumePrompt: () => void;

  // ----- Lifecycle ----- //
  reset: () => void;
};

// --------------------------------------------------------------------------
// Helpers
// --------------------------------------------------------------------------

const defaultStem = (): StemUiState => ({ volume: 1, muted: false });

const initialStems = (): Record<StemName, StemUiState> => ({
  vocals: defaultStem(),
  drums: defaultStem(),
  bass: defaultStem(),
  other: defaultStem(),
});

const initialTransport = (): TransportState => ({
  playing: false,
  position: 0,
  duration: 0,
  playbackRate: 1,
});

const initialPerDeck = <T,>(make: () => T): PerDeck<T> => ({
  a: make(),
  b: make(),
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// One per-deck "is the in-flight load still relevant?" token. Bumped on every
// new load or cancel; in-flight awaits check it at each await point.
const loadGen: PerDeck<number> = { a: 0, b: 0 };

// --------------------------------------------------------------------------
// Store
// --------------------------------------------------------------------------

export const useAppStore = create<AppState>((set, get) => {
  // Bridge engine RAF position emitters to Zustand, one subscription per deck.
  // We sync both `position` and `playing` here: the engine flips its own
  // `playing` flag to false on `onended` (natural end of song) and emits a
  // final position, so mirroring playing → store on every position update
  // ensures UI surfaces like the platter rotation stop the instant a song
  // reaches its end.
  for (const d of DECK_KEYS) {
    audioEngine.onPosition(d, (t) => {
      const tr = get().transport[d];
      const enginePlaying = audioEngine.isDeckPlaying(d);
      if (tr.position === t && tr.playing === enginePlaying) return;
      set((s) => ({
        transport: {
          ...s.transport,
          [d]: { ...tr, position: t, playing: enginePlaying },
        },
      }));
    });
  }

  // Read prior session for the "resume?" prompt.
  const persisted = loadPersisted();

  // Restore code immediately (cheap; doesn't trigger audio).
  const initialCode = persisted?.lastSession?.code ?? '';

  return {
    decks: initialPerDeck(() => null),
    stems: initialPerDeck(initialStems),
    loading: initialPerDeck<LoadingState>(() => ({ kind: 'idle' })),
    transport: initialPerDeck(initialTransport),

    code: initialCode,
    consoleMessages: [],

    recentTracks: persisted?.recentTracks ?? [],
    resumePrompt:
      persisted?.lastSession &&
      (persisted.lastSession.deckA || persisted.lastSession.deckB)
        ? persisted.lastSession
        : null,

    exportState: { kind: 'idle' },

    crossfader: 0,

    // ------------------------------------------------------------------ //
    // URL → audio pipeline
    // ------------------------------------------------------------------ //

    async loadUrl(url, deck) {
      const myGen = ++loadGen[deck];
      const stillCurrent = () => loadGen[deck] === myGen;

      audioEngine.unloadDeck(deck);
      set((s) => ({
        decks: { ...s.decks, [deck]: null },
        stems: { ...s.stems, [deck]: initialStems() },
        loading: { ...s.loading, [deck]: { kind: 'submitting' } },
        transport: { ...s.transport, [deck]: initialTransport() },
      }));
      schedulePersist(get);

      try {
        const resp = await postProcess({ url, deck });
        if (!stillCurrent()) return;

        let videoId = resp.video_id ?? null;
        if (!resp.cached) {
          if (!resp.job_id) {
            throw new Error('server returned no job_id and no cache hit');
          }
          videoId = await pollJob(deck, resp.job_id, set, stillCurrent);
          if (!stillCurrent()) return;
        }

        if (!videoId) throw new Error('no video_id resolved from server');

        set((s) => ({
          loading: {
            ...s.loading,
            [deck]: { kind: 'loading-audio', videoId: videoId! },
          },
        }));

        const meta = await getMeta(videoId);
        if (!stillCurrent()) return;

        // Now that we have a real title, add this track to the library list.
        // pushRecentTrack dedupes by URL, so re-loading a track just bumps
        // it to the top.
        set((s) => ({
          recentTracks: pushRecentTrack(s.recentTracks, {
            url,
            title: meta.title,
            videoId: videoId!,
            addedAt: Date.now(),
          }),
        }));

        const { duration } = await audioEngine.loadDeck(
          deck,
          videoId,
          meta.bpm,
          meta.downbeat_offset_seconds,
        );
        if (!stillCurrent()) {
          audioEngine.unloadDeck(deck);
          return;
        }

        set((s) => ({
          decks: { ...s.decks, [deck]: makeDeckInfo(meta, duration) },
          stems: { ...s.stems, [deck]: initialStems() },
          loading: { ...s.loading, [deck]: { kind: 'idle' } },
          transport: {
            ...s.transport,
            [deck]: { playing: false, position: 0, duration, playbackRate: 1 },
          },
        }));
        schedulePersist(get);

        // Re-apply code if any exists, so the new deck inherits the chain.
        if (get().code.trim()) get().evaluateCode();
      } catch (err) {
        if (!stillCurrent()) return;
        const message = err instanceof Error ? err.message : String(err);
        set((s) => ({
          loading: { ...s.loading, [deck]: { kind: 'error', message } },
        }));
      }
    },

    cancelLoading(deck) {
      loadGen[deck]++;
      audioEngine.unloadDeck(deck);
      set((s) => ({
        loading: { ...s.loading, [deck]: { kind: 'idle' } },
        decks: { ...s.decks, [deck]: null },
        stems: { ...s.stems, [deck]: initialStems() },
        transport: { ...s.transport, [deck]: initialTransport() },
      }));
      schedulePersist(get);
    },

    unloadDeck(deck) {
      loadGen[deck]++;
      audioEngine.unloadDeck(deck);
      set((s) => ({
        decks: { ...s.decks, [deck]: null },
        stems: { ...s.stems, [deck]: initialStems() },
        loading: { ...s.loading, [deck]: { kind: 'idle' } },
        transport: { ...s.transport, [deck]: initialTransport() },
      }));
      schedulePersist(get);
    },

    /** Library-dropdown cascade.
     *
     *  Decision order:
     *    1. If deck A is empty → load there.
     *    2. Else if deck B is empty → load there.
     *    3. Else → no-op. We refuse to overwrite a loaded deck from the
     *       library; the user has to explicitly eject first. This avoids
     *       silently nuking whichever side they were just mixing into.
     *
     *  We also bail if a deck is mid-load (`submitting` / `processing` /
     *  `loading-audio`) so a double-click can't start a second pipeline
     *  on top of the first. */
    async loadFromLibrary(url) {
      const s = get();
      const deckAvailable = (d: DeckKey): boolean => {
        return s.decks[d] === null && s.loading[d].kind === 'idle';
      };
      let target: DeckKey | null = null;
      if (deckAvailable('a')) target = 'a';
      else if (deckAvailable('b')) target = 'b';
      if (!target) return null;
      await get().loadUrl(url, target);
      return target;
    },

    // ------------------------------------------------------------------ //
    // Mixing
    // ------------------------------------------------------------------ //

    setStemVolume(deck, stem, volume) {
      const clamped = Math.max(0, Math.min(1, volume));
      audioEngine.setStemVolume(deck, stem, clamped);
      set((s) => ({
        stems: {
          ...s.stems,
          [deck]: {
            ...s.stems[deck],
            [stem]: { ...s.stems[deck][stem], volume: clamped },
          },
        },
      }));
      // Slider → code: rewrite the matching `gain(N)` literal if one exists.
      const code = get().code;
      const rewritten = rewriteGainLiteral(code, deck, stem, clamped);
      if (rewritten !== code) {
        set({ code: rewritten });
        schedulePersist(get);
      }
    },

    nudgeStemVolume(deck, stem, volume) {
      const clamped = Math.max(0, Math.min(1, volume));
      // Same engine call as setStemVolume, but we intentionally skip the
      // `gain(N)` code rewrite so a 60 Hz keyboard nudge doesn't thrash the
      // editor / localStorage / persistence pipeline.
      audioEngine.setStemVolume(deck, stem, clamped);
      set((s) => ({
        stems: {
          ...s.stems,
          [deck]: {
            ...s.stems[deck],
            [stem]: { ...s.stems[deck][stem], volume: clamped },
          },
        },
      }));
    },

    toggleStemMute(deck, stem) {
      const current = get().stems[deck][stem];
      const next = !current.muted;
      audioEngine.setStemMuted(deck, stem, next);
      set((s) => ({
        stems: {
          ...s.stems,
          [deck]: {
            ...s.stems[deck],
            [stem]: { ...s.stems[deck][stem], muted: next },
          },
        },
      }));
    },

    setCrossfader(value) {
      const clamped = Math.max(-1, Math.min(1, value));
      audioEngine.setCrossfader(clamped);
      set({ crossfader: clamped });
    },

    // ------------------------------------------------------------------ //
    // Transport
    // ------------------------------------------------------------------ //

    async play(deck) {
      if (!get().decks[deck]) return;
      await audioEngine.playDeck(deck);
      set((s) => ({
        transport: {
          ...s.transport,
          [deck]: { ...s.transport[deck], playing: true },
        },
      }));
    },

    pause(deck) {
      audioEngine.pauseDeck(deck);
      set((s) => ({
        transport: {
          ...s.transport,
          [deck]: { ...s.transport[deck], playing: false },
        },
      }));
    },

    seek(deck, seconds) {
      audioEngine.seekDeck(deck, seconds);
      set((s) => ({
        transport: {
          ...s.transport,
          [deck]: {
            ...s.transport[deck],
            position: audioEngine.getDeckPosition(deck),
          },
        },
      }));
    },

    async playBoth() {
      await audioEngine.playBothInSync();
      set((s) => {
        const next = { ...s.transport };
        for (const d of DECK_KEYS) {
          if (s.decks[d]) next[d] = { ...next[d], playing: true };
        }
        return { transport: next };
      });
    },

    pauseAll() {
      audioEngine.pauseAll();
      set((s) => {
        const next = { ...s.transport };
        for (const d of DECK_KEYS) {
          next[d] = { ...next[d], playing: false };
        }
        return { transport: next };
      });
    },

    // ------------------------------------------------------------------ //
    // Live coding
    // ------------------------------------------------------------------ //

    setCode(code) {
      set({ code });
      schedulePersist(get);
    },

    evaluateCode() {
      const code = get().code;
      const trimmed = code.trim();
      const looksEmpty =
        trimmed === '' ||
        trimmed
          .split('\n')
          .every((line) => line.trim() === '' || line.trim().startsWith('//'));
      if (looksEmpty) {
        audioEngine.clearGraph();
        pushConsole(set, get, { kind: 'info', text: 'graph cleared' });
        return;
      }

      const bpms = {
        a: get().decks.a?.bpm ?? null,
        b: get().decks.b?.bpm ?? null,
      };
      const loaded = {
        a: !!get().decks.a,
        b: !!get().decks.b,
      };

      const result = evaluate({ code, bpms, loaded });
      if (!result.ok) {
        const where =
          result.error.line !== undefined
            ? ` (line ${result.error.line}` +
              (result.error.column !== undefined
                ? `, col ${result.error.column})`
                : ')')
            : '';
        pushConsole(set, get, {
          kind: 'error',
          text: result.error.message + where,
        });
        return;
      }
      audioEngine.applyGraph(result.spec);

      // Mirror per-deck playbackRate into the store so visualisers can react
      // to sync() retunes without polling the engine on every render.
      set((s) => {
        const next = { ...s.transport };
        for (const d of DECK_KEYS) {
          const rate = audioEngine.getDeckPlaybackRate(d);
          if (next[d].playbackRate !== rate) {
            next[d] = { ...next[d], playbackRate: rate };
          }
        }
        return { transport: next };
      });

      // Code → sliders. Iterate every deck × stem; update those whose chain
      // includes a top-level gain or mute. Decks that aren't loaded are
      // skipped — there's no slider to update.
      const stemPatch: Partial<PerDeck<Record<StemName, StemUiState>>> = {};
      for (const d of DECK_KEYS) {
        if (!get().decks[d]) continue;
        for (const stem of STEM_NAMES) {
          const codeGain = extractTopLevelGain(result.spec.decks[d].stems[stem]);
          if (codeGain === null) continue;
          audioEngine.setStemVolume(d, stem, codeGain.volume);
          audioEngine.setStemMuted(d, stem, codeGain.muted);
          stemPatch[d] = {
            ...(stemPatch[d] ?? get().stems[d]),
            [stem]: { volume: codeGain.volume, muted: codeGain.muted },
          };
        }
      }
      if (Object.keys(stemPatch).length > 0) {
        set((s) => ({ stems: { ...s.stems, ...stemPatch } }));
      }

      pushConsole(set, get, { kind: 'success', text: 'evaluated' });
    },

    // ------------------------------------------------------------------ //
    // Export
    // ------------------------------------------------------------------ //

    async exportMp3(range) {
      if (get().exportState.kind === 'rendering') return;
      set({ exportState: { kind: 'rendering' } });
      try {
        const result = await exportToMp3(range);
        triggerDownload(result.blob, result.filename);
        set({ exportState: { kind: 'idle' } });
        pushConsole(set, get, {
          kind: 'success',
          text: `exported ${result.filename} (${result.durationSec.toFixed(1)}s)`,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        set({ exportState: { kind: 'error', message } });
        pushConsole(set, get, { kind: 'error', text: `export failed: ${message}` });
      }
    },

    // ------------------------------------------------------------------ //
    // Persistence
    // ------------------------------------------------------------------ //

    dismissResumePrompt() {
      set({ resumePrompt: null });
    },

    // ------------------------------------------------------------------ //
    // Reset
    // ------------------------------------------------------------------ //

    reset() {
      for (const d of DECK_KEYS) loadGen[d]++;
      audioEngine.unloadAll();
      audioEngine.setCrossfader(0);
      set({
        decks: initialPerDeck(() => null),
        stems: initialPerDeck(initialStems),
        loading: initialPerDeck<LoadingState>(() => ({ kind: 'idle' })),
        transport: initialPerDeck(initialTransport),
        code: '',
        consoleMessages: [],
        crossfader: 0,
      });
      schedulePersist(get);
    },
  };
});

// --------------------------------------------------------------------------
// Persistence sync — called from places that mutate persist-worthy state.
// --------------------------------------------------------------------------

function schedulePersist(get: () => AppState): void {
  const s = get();
  const a = s.decks.a;
  const b = s.decks.b;
  const session: PersistedSession | null =
    a || b || s.code
      ? {
          deckA: a ? { videoId: a.videoId, title: a.title } : null,
          deckB: b ? { videoId: b.videoId, title: b.title } : null,
          code: s.code,
        }
      : null;
  savePersisted({
    version: 1,
    lastSession: session,
    savedMixes: [],
    recentTracks: s.recentTracks,
  });
}

// Make sure unsaved state survives a refresh. We only register once.
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => flushPersisted());
}

// --------------------------------------------------------------------------
// Console message helper
// --------------------------------------------------------------------------

function pushConsole(
  set: (s: Partial<AppState> | ((s: AppState) => Partial<AppState>)) => void,
  get: () => AppState,
  msg: { kind: ConsoleMessage['kind']; text: string },
): void {
  const next: ConsoleMessage = { ...msg, timestamp: Date.now() };
  const existing = get().consoleMessages;
  const trimmed =
    existing.length >= 50 ? existing.slice(-49).concat(next) : existing.concat(next);
  set({ consoleMessages: trimmed });
}

// --------------------------------------------------------------------------
// Slider → code rewrite (PRD §12.4)
//
// Per-deck-aware: rewriting deck A's slider matches either `drums.gain(N)`
// (the bare-stem form) or `a.drums.gain(N)`. Deck B requires the `b.<stem>`
// form — there's no bare-stem fallback for B since the bare identifiers
// always refer to A.
// --------------------------------------------------------------------------

function rewriteGainLiteral(
  code: string,
  deck: DeckKey,
  stem: StemName,
  value: number,
): string {
  const formatted = formatGainValue(value);
  const lines = code.split('\n');

  // Build acceptable prefix patterns for the stem.
  //   deck A: "drums.<…>.gain(N)" or "a.drums.<…>.gain(N)"
  //   deck B: "b.drums.<…>.gain(N)"
  const prefixes: RegExp[] =
    deck === 'a'
      ? [
          new RegExp(`^${escapeRegex(stem)}\\b`),
          new RegExp(`^a\\.${escapeRegex(stem)}\\b`),
        ]
      : [new RegExp(`^b\\.${escapeRegex(stem)}\\b`)];

  const gainRe = /\.gain\(\s*-?\d*\.?\d+\s*\)/;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('//')) continue;
    if (!prefixes.some((re) => re.test(trimmed))) continue;
    if (!gainRe.test(line)) continue;
    lines[i] = line.replace(gainRe, `.gain(${formatted})`);
    return lines.join('\n');
  }
  return code;
}

function formatGainValue(v: number): string {
  if (v === 0) return '0';
  if (v === 1) return '1';
  return parseFloat(v.toFixed(2)).toString();
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// --------------------------------------------------------------------------
// Internal helpers
// --------------------------------------------------------------------------

function makeDeckInfo(meta: TrackMeta, duration: number): DeckInfo {
  return {
    videoId: meta.video_id,
    title: meta.title,
    artist: meta.artist ?? null,
    durationSeconds: duration || meta.duration_seconds,
    bpm: meta.bpm,
  };
}

async function pollJob(
  deck: DeckKey,
  jobId: string,
  set: (
    partial: Partial<AppState> | ((s: AppState) => Partial<AppState>),
  ) => void,
  stillCurrent: () => boolean,
): Promise<string> {
  for (;;) {
    const status = await getJob(jobId);
    if (!stillCurrent()) throw new Error('cancelled');
    set((s: AppState) => ({
      loading: {
        ...s.loading,
        [deck]: {
          kind: 'processing',
          jobId,
          status: status.status,
          progress: status.progress,
        },
      },
    }));
    if (status.status === 'done') {
      if (!status.video_id) throw new Error('job done but no video_id');
      return status.video_id;
    }
    if (status.status === 'failed') {
      throw new Error(status.error || 'job failed');
    }
    await sleep(750);
    if (!stillCurrent()) throw new Error('cancelled');
  }
}
