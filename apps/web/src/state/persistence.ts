// persistence.ts — localStorage sync for the app's resumable state.
//
// Per PRD §13.2, the localStorage payload looks like:
//   {
//     version: 1,
//     lastSession: { deckA, deckB, code } | null,
//     savedMixes: [] (reserved for future use),
//     recentTracks: RecentTrack[]
//   }
//
// Strategy:
//   - On store init, read once, surface a "resume?" prompt to the user via
//     `loadPersisted`. We do NOT auto-load decks — re-running the audio
//     pipeline is slow.
//   - On every relevant state change, write a debounced snapshot.

const KEY = 'strand.v1';
const VERSION = 1;

export type PersistedDeck = {
  videoId: string;
  title: string;
};

export type PersistedSession = {
  deckA: PersistedDeck | null;
  deckB: PersistedDeck | null;
  code: string;
};

/** A single entry in the library dropdown. `videoId` is captured once the
 *  backend has resolved the track so subsequent loads can hit the disk cache
 *  immediately. `addedAt` (ms epoch) is what orders the dropdown. */
export type RecentTrack = {
  url: string;
  title: string;
  videoId: string;
  addedAt: number;
};

export type PersistedState = {
  version: 1;
  lastSession: PersistedSession | null;
  /** Reserved by PRD §13.2; populated when we ship saved mixes. */
  savedMixes: unknown[];
  /** Most recently *successfully loaded* tracks, newest first, capped at 10. */
  recentTracks: RecentTrack[];
};

// --------------------------------------------------------------------------
// Read
// --------------------------------------------------------------------------

export function loadPersisted(): PersistedState | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedState>;
    if (parsed.version !== VERSION) return null;
    // Note: we intentionally do NOT backfill from the legacy `recentUrls`
    // shape — those entries only had URLs, not titles, and surfacing them
    // in the Library would just clutter the dropdown with cryptic
    // youtube.com/watch?v=… strings. Old entries are dropped silently;
    // they reappear with proper titles the next time the user loads them.
    // Defensive: an earlier version of this code backfilled legacy URL-only
    // entries into recentTracks with `title = url` and `videoId = ''`. Strip
    // those on read so the dropdown only ever shows properly-titled items.
    const cleaned = (parsed.recentTracks ?? []).filter(
      (t) => t && t.videoId && t.title && t.title !== t.url,
    );
    return {
      version: VERSION,
      lastSession: parsed.lastSession ?? null,
      savedMixes: parsed.savedMixes ?? [],
      recentTracks: cleaned,
    };
  } catch {
    // Corrupted JSON or storage access denied (e.g. third-party cookie
    // blocks). Treat as no prior state.
    return null;
  }
}

// --------------------------------------------------------------------------
// Write (debounced)
// --------------------------------------------------------------------------

let writeTimer: ReturnType<typeof setTimeout> | null = null;
let pending: PersistedState | null = null;

const DEBOUNCE_MS = 500;

export function savePersisted(state: PersistedState): void {
  pending = state;
  if (writeTimer !== null) return;
  writeTimer = setTimeout(() => {
    writeTimer = null;
    const snapshot = pending;
    pending = null;
    if (!snapshot) return;
    try {
      localStorage.setItem(KEY, JSON.stringify(snapshot));
    } catch {
      // Quota exceeded / storage denied. Silently drop; the user's session
      // just won't survive a refresh.
    }
  }, DEBOUNCE_MS);
}

/** Force-flush whatever's pending. Useful in beforeunload handlers. */
export function flushPersisted(): void {
  if (writeTimer === null || !pending) return;
  clearTimeout(writeTimer);
  writeTimer = null;
  try {
    localStorage.setItem(KEY, JSON.stringify(pending));
  } catch {
    /* ignore */
  }
  pending = null;
}

// --------------------------------------------------------------------------
// Recent tracks helper
// --------------------------------------------------------------------------

const MAX_RECENT = 10;

/** Insert (or move) a track to the front of the recents list, deduped by
 *  URL. If an entry for the same URL already exists, its title/videoId
 *  fields are upgraded with the freshly-resolved values (which is how a
 *  legacy "title=URL" placeholder gets a real title once the user loads
 *  the track for the first time after the upgrade). */
export function pushRecentTrack(
  existing: RecentTrack[],
  track: RecentTrack,
): RecentTrack[] {
  const filtered = existing.filter((t) => t.url !== track.url);
  return [track, ...filtered].slice(0, MAX_RECENT);
}
