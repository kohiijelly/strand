// ResumePrompt.tsx — a one-time prompt shown on app boot if the previous
// session had any decks or code. Loading the prior tracks is opt-in because
// re-running the audio pipeline isn't free.

import { useAppStore } from '../state/store';

export function ResumePrompt() {
  const session = useAppStore((s) => s.resumePrompt);
  const dismiss = useAppStore((s) => s.dismissResumePrompt);
  const loadUrl = useAppStore((s) => s.loadUrl);

  if (!session) return null;

  const items: Array<{ deck: 'a' | 'b'; title: string; videoId: string }> = [];
  if (session.deckA) items.push({ deck: 'a', ...session.deckA });
  if (session.deckB) items.push({ deck: 'b', ...session.deckB });

  return (
    <div className="resume">
      <div className="resume__text">
        <strong>resume last session</strong>
        <span className="resume__hint">
          {items.length > 0
            ? items
                .map((i) => `[${i.deck.toUpperCase()}] ${i.title}`)
                .join('  ·  ')
            : 'no tracks — just code'}
        </span>
      </div>
      <div className="resume__actions">
        {items.length > 0 && (
          <button
            type="button"
            className="urlbar__btn"
            onClick={() => {
              // Trigger a load for each saved deck. The URL re-uses the
              // YouTube watch URL form so the backend's cache lookup hits
              // immediately.
              for (const i of items) {
                const url = `https://www.youtube.com/watch?v=${i.videoId}`;
                void loadUrl(url, i.deck);
              }
              dismiss();
            }}
          >
            resume
          </button>
        )}
        <button
          type="button"
          className="urlbar__btn urlbar__btn--ghost"
          onClick={dismiss}
        >
          dismiss
        </button>
      </div>
    </div>
  );
}
