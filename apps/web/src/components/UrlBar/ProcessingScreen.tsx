// ProcessingScreen.tsx — per-deck progress card. Translates the backend's
// status enum into human text.

import type { DeckKey } from '../../audio/stems';
import { useAppStore } from '../../state/store';

const STATUS_LABEL: Record<string, string> = {
  queued: 'queued',
  downloading: 'downloading audio',
  separating: 'separating stems',
  encoding: 'encoding to opus',
  done: 'done',
  failed: 'failed',
};

type Props = { deck: DeckKey };

export function ProcessingScreen({ deck }: Props) {
  const loading = useAppStore((s) => s.loading[deck]);

  if (
    loading.kind !== 'submitting' &&
    loading.kind !== 'processing' &&
    loading.kind !== 'loading-audio'
  ) {
    return null;
  }

  let label = '';
  let progress = 0;
  if (loading.kind === 'submitting') {
    label = 'submitting…';
    progress = 0;
  } else if (loading.kind === 'processing') {
    label = STATUS_LABEL[loading.status] ?? loading.status;
    progress = loading.progress;
  } else {
    label = 'loading stems';
    progress = 0.98;
  }

  const pct = Math.round(progress * 100);

  // ASCII progress bar — 24 cells; filled with `█`, empty with `░`. Wrapping
  // the run in a phosphor span lets CSS apply a glow without colouring the
  // empty cells.
  const CELLS = 24;
  const filled = Math.max(0, Math.min(CELLS, Math.round((pct / 100) * CELLS)));
  const empty = CELLS - filled;

  return (
    <div className="processing">
      <div className="processing__row">
        <span className="processing__label">
          deck {deck.toUpperCase()} :: {label}
        </span>
        <span className="processing__pct">{pct}%</span>
      </div>
      <div className="processing__bar" aria-hidden>
        [<span className="processing__bar-fill">{'█'.repeat(filled)}</span>
        {'░'.repeat(empty)}]
      </div>
    </div>
  );
}
