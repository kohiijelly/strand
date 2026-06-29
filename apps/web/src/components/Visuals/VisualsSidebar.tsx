// VisualsSidebar — the right-hand 25% column of the workspace.
//
// Contains one Platter per loaded deck. When neither deck is loaded we show
// a brief help card so the column doesn't read as a broken empty box.

import { DECK_KEYS } from '../../audio/stems';
import { useAppStore } from '../../state/store';

import { LibraryDropdown } from './LibraryDropdown';
import { Platter } from './Platter';

export function VisualsSidebar() {
  const decks = useAppStore((s) => s.decks);
  const anyLoaded = decks.a !== null || decks.b !== null;

  return (
    <aside className="visuals">
      <LibraryDropdown />
      {!anyLoaded && (
        <div className="visuals__empty">
          <h3>no platters yet</h3>
          <p>
            paste a youtube URL above to load deck A, then load a second URL
            into deck B for two-deck mixing.
          </p>
        </div>
      )}
      {DECK_KEYS.map((d) =>
        decks[d] ? <Platter key={d} deck={d} /> : null,
      )}
    </aside>
  );
}
