// ExportButton.tsx — top-right export control. Click → modal with range
// options → kicks off offline render + MP3 encode → triggers download.

import { useState } from 'react';

import type { ExportRange } from '../audio/export';
import { useAppStore } from '../state/store';

export function ExportButton() {
  const decks = useAppStore((s) => s.decks);
  const exportState = useAppStore((s) => s.exportState);
  const exportMp3 = useAppStore((s) => s.exportMp3);
  const [open, setOpen] = useState(false);
  const [range, setRange] = useState<ExportRange>({ kind: 'bars', bars: 16 });

  const anyLoaded = decks.a !== null || decks.b !== null;
  const rendering = exportState.kind === 'rendering';

  return (
    <>
      <button
        type="button"
        className="export-btn"
        onClick={() => setOpen(true)}
        disabled={!anyLoaded || rendering}
        title={anyLoaded ? 'export current mix to MP3' : 'load a track first'}
      >
        {rendering ? 'exporting…' : 'export'}
      </button>

      {open && !rendering && (
        <div className="modal" role="dialog" aria-label="export options" onClick={() => setOpen(false)}>
          <div className="modal__card" onClick={(e) => e.stopPropagation()}>
            <h3 className="modal__title">export mp3</h3>
            <p className="modal__hint">
              renders the current graph (effects, mix routes, transitions)
              starting from each deck's current playback position.
            </p>

            <fieldset className="modal__choices">
              <legend>length</legend>
              <label className="modal__choice">
                <input
                  type="radio"
                  name="range"
                  checked={range.kind === 'bars' && range.bars === 16}
                  onChange={() => setRange({ kind: 'bars', bars: 16 })}
                />
                16 bars
              </label>
              <label className="modal__choice">
                <input
                  type="radio"
                  name="range"
                  checked={range.kind === 'bars' && range.bars === 32}
                  onChange={() => setRange({ kind: 'bars', bars: 32 })}
                />
                32 bars
              </label>
              <label className="modal__choice">
                <input
                  type="radio"
                  name="range"
                  checked={range.kind === 'whole'}
                  onChange={() => setRange({ kind: 'whole' })}
                />
                whole track (remaining)
              </label>
            </fieldset>

            <div className="modal__actions">
              <button
                type="button"
                className="urlbar__btn urlbar__btn--ghost"
                onClick={() => setOpen(false)}
              >
                cancel
              </button>
              <button
                type="button"
                className="urlbar__btn"
                onClick={async () => {
                  setOpen(false);
                  await exportMp3(range);
                }}
              >
                render
              </button>
            </div>

            {exportState.kind === 'error' && (
              <div className="modal__error">{exportState.message}</div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
