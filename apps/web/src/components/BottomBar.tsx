// BottomBar.tsx — the minimal master transport, anchored to the bottom of
// the workspace.
//
// Layout (left → right):
//   - Master ▶ / ❚❚ button. Plays both loaded decks at the exact same
//     AudioContext clock tick (engine.playBothInSync). Falls back to a
//     single-deck play if only one is loaded.
//   - Per-deck mini-progress: deck letter · current/total time · seek bar.
//   - Crossfader (only when both decks are loaded).
//   - Keyboard-hint expander.
//
// Note: there are no per-stem sliders anywhere in the app any more — the
// only way to change volume is the DSL editor or the live keyboard
// controller. The platter rings are the readout.

import { useState } from 'react';

import { DECK_KEYS, type DeckKey } from '../audio/stems';
import { useAppStore } from '../state/store';

export function BottomBar() {
  const decks = useAppStore((s) => s.decks);
  const transport = useAppStore((s) => s.transport);
  const crossfader = useAppStore((s) => s.crossfader);
  const playBoth = useAppStore((s) => s.playBoth);
  const pauseAllAction = useAppStore((s) => s.pauseAll);
  const setCrossfader = useAppStore((s) => s.setCrossfader);
  const seek = useAppStore((s) => s.seek);
  const play = useAppStore((s) => s.play);
  const pause = useAppStore((s) => s.pause);
  const [showHint, setShowHint] = useState(false);

  const loadedDecks = DECK_KEYS.filter((d) => decks[d] !== null);
  const anyLoaded = loadedDecks.length > 0;
  const anyPlaying = loadedDecks.some((d) => transport[d].playing);
  const twoDeck = loadedDecks.length === 2;

  return (
    <footer className={`bottombar ${!anyLoaded ? 'bottombar--empty' : ''}`}>
      <button
        type="button"
        className={`sync-btn ${anyPlaying ? 'sync-btn--pause' : ''}`}
        onClick={() => {
          if (!anyLoaded) return;
          if (anyPlaying) pauseAllAction();
          else void playBoth();
        }}
        disabled={!anyLoaded}
        title={
          !anyLoaded
            ? 'load a track to play'
            : twoDeck
              ? anyPlaying
                ? 'pause both decks'
                : 'play both decks in sync (sample-accurate)'
              : anyPlaying
                ? 'pause'
                : 'play'
        }
      >
        <span className="sync-btn__icon" aria-hidden>
          {anyPlaying ? '❚❚' : '▶'}
        </span>
        <span className="sync-btn__label">
          {!anyLoaded
            ? 'PLAY'
            : anyPlaying
              ? 'PAUSE'
              : twoDeck
                ? 'SYNC PLAY'
                : 'PLAY'}
        </span>
      </button>

      <div className="bottombar__progress">
        {DECK_KEYS.map((d) =>
          decks[d] ? (
            <DeckProgress
              key={d}
              deck={d}
              title={decks[d]?.title ?? ''}
              position={transport[d].position}
              duration={transport[d].duration}
              playing={transport[d].playing}
              onSeek={(t) => seek(d, t)}
              onPlayPause={() => {
                if (transport[d].playing) pause(d);
                else void play(d);
              }}
            />
          ) : null,
        )}
        {!anyLoaded && (
          <span className="bottombar__hint">
            paste a youtube url above to load deck A
          </span>
        )}
      </div>

      {twoDeck && (
        <div className="crossfader">
          <span className="crossfader__end crossfader__end--a">A</span>
          <input
            className="crossfader__bar"
            type="range"
            min={-1}
            max={1}
            step={0.001}
            value={crossfader}
            onChange={(e) => setCrossfader(Number(e.target.value))}
            aria-label="crossfader"
          />
          <span className="crossfader__end crossfader__end--b">B</span>
        </div>
      )}

      <button
        type="button"
        className="kbd-hint__toggle"
        onClick={() => setShowHint((v) => !v)}
        aria-expanded={showHint}
        title="show live keyboard controller bindings"
      >
        ⌨ KEYS {showHint ? '▾' : '▸'}
      </button>

      {showHint && (
        <div className="bottombar__hint-overlay">
          <KeyboardHint onClose={() => setShowHint(false)} />
        </div>
      )}
    </footer>
  );
}

// --------------------------------------------------------------------------
// Per-deck mini progress
// --------------------------------------------------------------------------

type ProgressProps = {
  deck: DeckKey;
  title: string;
  position: number;
  duration: number;
  playing: boolean;
  onSeek: (t: number) => void;
  onPlayPause: () => void;
};

function DeckProgress({
  deck,
  title,
  position,
  duration,
  playing,
  onSeek,
  onPlayPause,
}: ProgressProps) {
  return (
    <div className={`deckbar deckbar--${deck}`}>
      <span className="deckbar__label">{deck.toUpperCase()}</span>
      {/* Per-deck play / pause. The master SYNC PLAY still exists for
          sample-accurate two-deck launches; this gives the user the
          everyday "just play this one" affordance back. */}
      <button
        type="button"
        className={`deckbar__play ${playing ? 'is-playing' : ''}`}
        onClick={onPlayPause}
        title={playing ? `pause deck ${deck.toUpperCase()}` : `play deck ${deck.toUpperCase()}`}
        aria-label={playing ? `pause deck ${deck.toUpperCase()}` : `play deck ${deck.toUpperCase()}`}
      >
        {playing ? '❚❚' : '▶'}
      </button>
      <span className="deckbar__title" title={title}>
        {title}
      </span>
      <input
        className="deckbar__scrub"
        type="range"
        min={0}
        max={Math.max(0.0001, duration)}
        step={0.01}
        value={position}
        onChange={(e) => onSeek(Number(e.target.value))}
        aria-label={`deck ${deck} scrub`}
      />
      <span className="deckbar__time">
        {formatTime(position)} / {formatTime(duration)}
      </span>
    </div>
  );
}

function formatTime(s: number): string {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60)
    .toString()
    .padStart(2, '0');
  return `${m}:${sec}`;
}

// --------------------------------------------------------------------------
// Keyboard hint — same content as the previous GlobalControls panel.
// --------------------------------------------------------------------------

function KeyboardHint({ onClose }: { onClose: () => void }) {
  return (
    <div className="kbd-hint" role="dialog" aria-label="keyboard controller bindings">
      <button
        type="button"
        className="kbd-hint__close"
        onClick={onClose}
        aria-label="close keyboard hint"
      >
        ×
      </button>
      <div className="kbd-hint__col">
        <div className="kbd-hint__title">deck A (left hand)</div>
        <KeyRow stem="vocals" up="Q" down="A" mute="Z" />
        <KeyRow stem="drums" up="W" down="S" mute="X" />
        <KeyRow stem="bass" up="E" down="D" mute="C" />
        <KeyRow stem="other" up="R" down="F" mute="V" />
      </div>
      <div className="kbd-hint__col">
        <div className="kbd-hint__title">deck B (right hand)</div>
        <KeyRow stem="vocals" up="U" down="J" mute="M" />
        <KeyRow stem="drums" up="I" down="K" mute="," />
        <KeyRow stem="bass" up="O" down="L" mute="." />
        <KeyRow stem="other" up="P" down=";" mute="/" />
      </div>
      <div className="kbd-hint__col">
        <div className="kbd-hint__title">global</div>
        <div className="kbd-hint__row">
          <span className="kbd-hint__name">crossfader →A</span>
          <Key label="←" />
        </div>
        <div className="kbd-hint__row">
          <span className="kbd-hint__name">crossfader →B</span>
          <Key label="→" />
        </div>
        <div className="kbd-hint__row">
          <span className="kbd-hint__name">fine mode (5×)</span>
          <Key label="Shift" />
        </div>
        <div className="kbd-hint__note">
          hold up/down keys for continuous slide. tap mute to toggle.
        </div>
        <div className="kbd-hint__note">
          keys only fire when focus is outside the editor — click anywhere
          outside the code pane first.
        </div>
      </div>
    </div>
  );
}

function KeyRow({
  stem,
  up,
  down,
  mute,
}: {
  stem: string;
  up: string;
  down: string;
  mute: string;
}) {
  return (
    <div className="kbd-hint__row">
      <span className="kbd-hint__name">{stem}</span>
      <span className="kbd-hint__keys">
        <Key label={up} />
        <span className="kbd-hint__sep">↓</span>
        <Key label={down} />
        <span className="kbd-hint__sep">·</span>
        <Key label={mute} title="mute" />
      </span>
    </div>
  );
}

function Key({ label, title }: { label: string; title?: string }) {
  return (
    <kbd className="kbd-hint__key" title={title}>
      {label}
    </kbd>
  );
}
