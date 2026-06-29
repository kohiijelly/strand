// UrlInput.tsx — paste a YouTube URL, pick a deck, hit Enter or click Load.
//
// The deck selector defaults to whichever deck is empty (A if both empty,
// B if A is loaded). The user can override before submitting.

import { useEffect, useMemo, useState } from 'react';

import { DECK_KEYS, type DeckKey } from '../../audio/stems';
import { useAppStore } from '../../state/store';

export function UrlInput() {
  const loading = useAppStore((s) => s.loading);
  const decks = useAppStore((s) => s.decks);
  const loadUrl = useAppStore((s) => s.loadUrl);
  const cancelLoading = useAppStore((s) => s.cancelLoading);

  // Default: load into the first empty deck.
  const defaultDeck: DeckKey = useMemo(() => {
    if (!decks.a) return 'a';
    if (!decks.b) return 'b';
    return 'a';
  }, [decks.a, decks.b]);

  const [target, setTarget] = useState<DeckKey>(defaultDeck);
  const [value, setValue] = useState('');

  // Keep the dropdown in sync with the natural default as decks load/unload,
  // but don't fight the user if they explicitly picked a deck.
  const [userOverrode, setUserOverrode] = useState(false);
  useEffect(() => {
    if (!userOverrode) setTarget(defaultDeck);
  }, [defaultDeck, userOverrode]);

  const targetLoading = loading[target];
  const busy =
    targetLoading.kind === 'submitting' ||
    targetLoading.kind === 'processing' ||
    targetLoading.kind === 'loading-audio';

  function submit(e?: React.FormEvent) {
    e?.preventDefault();
    const trimmed = value.trim();
    if (!trimmed || busy) return;
    void loadUrl(trimmed, target);
    setValue('');
  }

  // The error display: per-deck, only when not busy.
  const errs = DECK_KEYS
    .map((d) => ({ d, msg: loading[d].kind === 'error' ? (loading[d] as { kind: 'error'; message: string }).message : null }))
    .filter((x): x is { d: DeckKey; msg: string } => x.msg !== null);

  return (
    <form className="urlbar" onSubmit={submit}>
      <select
        className="urlbar__deck"
        value={target}
        onChange={(e) => {
          setTarget(e.target.value as DeckKey);
          setUserOverrode(true);
        }}
        disabled={busy}
        aria-label="target deck"
      >
        <option value="a">deck A {decks.a ? '(loaded)' : ''}</option>
        <option value="b">deck B {decks.b ? '(loaded)' : ''}</option>
      </select>

      <input
        className="urlbar__input"
        type="text"
        placeholder={`▮ paste a youtube url for deck ${target.toUpperCase()}…`}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        disabled={busy}
        spellCheck={false}
        autoFocus
      />
      {busy ? (
        <button
          type="button"
          className="urlbar__btn urlbar__btn--ghost"
          onClick={() => cancelLoading(target)}
        >
          cancel
        </button>
      ) : (
        <button type="submit" className="urlbar__btn">
          load
        </button>
      )}

      {errs.map(({ d, msg }) => (
        <div key={d} className="urlbar__error" role="alert">
          deck {d.toUpperCase()}: {msg}
        </div>
      ))}
    </form>
  );
}
