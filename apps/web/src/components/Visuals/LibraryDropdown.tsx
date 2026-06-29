// LibraryDropdown.tsx — recents picker that lives at the top of the visuals
// sidebar.
//
// Behavior:
//   - Anchored under the "library" button at the top of the sidebar.
//   - Opens on click, closes on:
//       · clicking outside the dropdown
//       · pressing Escape
//       · selecting a track (after the cascade resolves a target deck)
//   - Each row shows the track title and a small "+ load" button.
//   - Hitting "+ load" routes the track via the smart cascade:
//       Deck A empty?  →  load there.
//       Else Deck B empty?  →  load there.
//       Else  →  disable the row; we won't overwrite a loaded deck.
//   - A track that is already loaded on either deck is shown but its load
//     button is disabled with a "currently on deck X" hint, so the user can
//     still see their full library without misclicking onto an active mix.

import { useEffect, useRef, useState } from 'react';

import { DECK_KEYS, type DeckKey } from '../../audio/stems';
import { useAppStore } from '../../state/store';

export function LibraryDropdown() {
  const tracks = useAppStore((s) => s.recentTracks);
  const decks = useAppStore((s) => s.decks);
  const loading = useAppStore((s) => s.loading);
  const loadFromLibrary = useAppStore((s) => s.loadFromLibrary);

  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  // Close on outside click / Escape.
  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      const root = rootRef.current;
      if (!root) return;
      if (!root.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    // Defer the click listener to the *next* tick so the same click that
    // opened the dropdown doesn't immediately close it.
    const t = setTimeout(() => document.addEventListener('mousedown', onDocClick), 0);
    document.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(t);
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  // Which deck a given URL is sitting on right now (if any).
  const deckForUrl = (url: string): DeckKey | null => {
    for (const d of DECK_KEYS) {
      const info = decks[d];
      if (!info) continue;
      // Match by videoId when possible (the same upload may have been
      // pasted via different URL flavours), fall back to URL string.
      const track = tracks.find((t) => t.url === url);
      if (track && track.videoId && info.videoId === track.videoId) return d;
      // Fallback: video IDs identical even when persisted track is empty.
    }
    return null;
  };

  const aFull = decks.a !== null || isBusy(loading.a);
  const bFull = decks.b !== null || isBusy(loading.b);
  const noOpenDeck = aFull && bFull;

  const handleLoad = async (url: string) => {
    const target = await loadFromLibrary(url);
    if (target !== null) setOpen(false);
  };

  return (
    <div className="library" ref={rootRef}>
      <button
        type="button"
        className={`library__toggle ${open ? 'is-open' : ''}`}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="listbox"
        title="recently loaded tracks"
      >
        <span className="library__toggle-icon" aria-hidden>
          ~/
        </span>
        <span className="library__toggle-label">library</span>
        <span className="library__toggle-count">
          {tracks.length > 0 ? tracks.length : '0'}
        </span>
        <span className="library__toggle-caret" aria-hidden>
          {open ? '▾' : '▸'}
        </span>
      </button>

      {open && (
        <div className="library__panel" role="listbox">
          {tracks.length === 0 ? (
            <div className="library__empty">
              no recently loaded tracks yet — paste a youtube URL above and
              they'll start showing up here.
            </div>
          ) : (
            <ul className="library__list">
              {tracks.map((t) => {
                const onDeck = deckForUrl(t.url);
                const disabled = noOpenDeck || onDeck !== null;
                const hint =
                  onDeck !== null
                    ? `already on deck ${onDeck.toUpperCase()}`
                    : noOpenDeck
                      ? 'both decks full — unload one first'
                      : 'load into next empty deck';
                return (
                  <li key={t.url} className="library__row" role="option">
                    <span className="library__row-title" title={t.title}>
                      {t.title}
                    </span>
                    <button
                      type="button"
                      className="library__row-load"
                      onClick={() => void handleLoad(t.url)}
                      disabled={disabled}
                      title={hint}
                      aria-label={`${hint}: ${t.title}`}
                    >
                      {onDeck !== null ? '—' : '+'}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function isBusy(l: { kind: string }): boolean {
  return (
    l.kind === 'submitting' ||
    l.kind === 'processing' ||
    l.kind === 'loading-audio'
  );
}
