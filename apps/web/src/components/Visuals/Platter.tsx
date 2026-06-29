// Platter.tsx — ASCII matrix visualiser, one per deck.
//
// Visual model
//   - A rectangular grid of upright Courier New characters fills the disc
//     area. No SVG, no concentric rings, no rotating glyphs anywhere —
//     letters stay perfectly upright at all times.
//   - The grid is clipped to a circular silhouette by:
//       1. A pre-computed cell mask (`buildDiscMask`) that emits empty space
//          for any cell outside the inscribed circle, so the matrix's shape
//          itself reads as a disc even on a transparent background.
//       2. A round CSS frame on the wrapper that adds a subtle phosphor
//          outline — purely decorative; the JS mask is the source of truth.
//
// Audio reactivity — "scattered erase"
//   - Each cell carries a stable `noise ∈ [0, 1)` set once at startup.
//   - On every frame we compute `combinedGain` = mean of the four stems'
//     effective gains (muted → 0) and render the cell's character only when
//     `noise < combinedGain`. A cell that fails the check is replaced with
//     a non-breaking space, so the matrix geometry never shifts.
//   - Because each cell's noise is independent, lowering the gain drops
//     characters uniformly across the whole field rather than carving out
//     contiguous chunks. At gain = 1.0 every cell is visible; at gain = 0
//     the matrix dissolves completely; intermediate values fade evenly.
//
// "Rotation" — clockwise sampling around the disc centre
//   - Each frame we sample the source matrix at the point that would have
//     mapped to the current display cell after a clockwise rotation of
//     `angle` radians. For every display cell (r, c) the loop computes the
//     visual offset from disc centre, rotates that vector backwards by
//     `angle`, snaps the result to the nearest source cell, and copies its
//     character + noise.
//   - The rotation speed is `BASE_RADIANS_PER_SEC × playbackRate`, so one
//     full clockwise revolution takes ~6 s at rate = 1. The glyphs are
//     never rotated — only their source positions are — so letters stay
//     perfectly upright while the texture appears to spin.
//   - When the deck isn't playing the rotation pauses (same as the real
//     thing).
//
// Performance
//   - One `requestAnimationFrame` loop owns the per-frame matrix text. It
//     reads `gainRef` / `rateRef` / `playingRef` (kept in sync by React on
//     every store change) and writes the new string straight into a `<pre>`
//     via `textContent`. ~36 × 22 chars × 60 fps × 2 decks is negligible
//     work and bypasses React reconciliation entirely on the hot path.

import { useEffect, useMemo, useRef } from 'react';

import { type DeckKey, type StemName } from '../../audio/stems';
import { useAppStore } from '../../state/store';

const STEM_NAMES: readonly StemName[] = ['vocals', 'drums', 'bass', 'other'];

// Grid dimensions. Picked so the matrix is approximately square in visual
// space once the Courier glyph aspect ratio (~0.6 wide per 1 tall) is taken
// into account: 36 cols × 0.6 ≈ 22 visual units wide, which matches 22 rows
// tall. Keeping it close to square avoids weird elongation when the disc
// frame forces aspect-ratio: 1 below.
const GRID_COLS = 36;
const GRID_ROWS = 22;

// Mixed alphabet so the field reads as textured noise. Heavily weighted
// toward letters (mixed case) — a few digits and a single sparse sigil
// thrown in for texture, but nothing arcane. Anything in this string is
// fair game; everything renders at uniform width in Courier New.
const CHAR_POOL =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZ' +
  'abcdefghijklmnopqrstuvwxyz' +
  'ABCDEFGHIJKLMNOPQRSTUVWXYZ' +
  'abcdefghijklmnopqrstuvwxyz' +
  '0123456789' +
  '+-*';

// Courier glyph aspect (width / height) used by the disc mask to compute
// which cells fall inside the inscribed circle.
const CHAR_ASPECT = 0.6;

// Radius of the empty CD-style centre hole, expressed as a fraction of the
// disc radius. ~12% lines up with the spindle hole on a real compact disc.
const CENTER_HOLE_FRACTION = 0.12;

// One full clockwise revolution every 6 s at playbackRate = 1 — slow enough
// that individual glyphs are readable as they swing around, fast enough that
// a rate change from `b.sync(a)` reads as a visible tempo shift.
const BASE_RADIANS_PER_SEC = (Math.PI * 2) / 6;
const TAU = Math.PI * 2;

type Cell = { char: string; noise: number };

// Mulberry32 — small, fast, deterministic PRNG. We need stable noise so the
// "which cells are visible" pattern doesn't flicker every frame even at a
// fixed gain.
function makeRng(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generateMatrix(rows: number, cols: number, seed: number): Cell[][] {
  const rnd = makeRng(seed);
  const matrix: Cell[][] = [];
  for (let r = 0; r < rows; r++) {
    const row: Cell[] = [];
    for (let c = 0; c < cols; c++) {
      const char = CHAR_POOL[Math.floor(rnd() * CHAR_POOL.length)];
      const noise = rnd();
      row.push({ char, noise });
    }
    matrix.push(row);
  }
  return matrix;
}

// True for cells whose visual centre lies inside the disc annulus — i.e.
// inside the outer disc AND outside the centre spindle hole. Accounts for
// the Courier glyph aspect ratio so the disc reads as round once rendered.
function buildDiscMask(
  rows: number,
  cols: number,
  aspect: number,
): boolean[][] {
  const cx = (cols - 1) / 2;
  const cy = (rows - 1) / 2;
  const halfW = (cols * aspect) / 2;
  const halfH = rows / 2;
  // Outer radius in *visual* units (after glyph aspect is applied). Pulled
  // in a touch so cells right at the boundary don't visually poke out.
  const outer = Math.min(halfW, halfH) - 0.5;
  const outer2 = outer * outer;
  // Inner radius creates the CD spindle hole at the centre.
  const inner = outer * CENTER_HOLE_FRACTION;
  const inner2 = inner * inner;
  const mask: boolean[][] = [];
  for (let r = 0; r < rows; r++) {
    const row: boolean[] = [];
    for (let c = 0; c < cols; c++) {
      const dx = (c - cx) * aspect;
      const dy = r - cy;
      const d2 = dx * dx + dy * dy;
      row.push(d2 <= outer2 && d2 >= inner2);
    }
    mask.push(row);
  }
  return mask;
}

type Props = { deck: DeckKey };

export function Platter({ deck }: Props) {
  const info = useAppStore((s) => s.decks[deck]);
  const stems = useAppStore((s) => s.stems[deck]);
  const transport = useAppStore((s) => s.transport[deck]);
  const unloadDeck = useAppStore((s) => s.unloadDeck);

  // Mean of effective stem gains. The matrix density follows this single
  // scalar — per the spec, individual stem colours are no longer meaningful.
  const combinedGain = useMemo(() => {
    let sum = 0;
    for (const name of STEM_NAMES) {
      const ui = stems[name];
      sum += ui.muted ? 0 : ui.volume;
    }
    return sum / STEM_NAMES.length;
  }, [stems]);

  // Refs the RAF loop reads each frame. Updated on every render so the loop
  // always sees the latest gain / rate / playing state without re-installing
  // itself.
  const matrixRef = useRef<HTMLPreElement>(null);
  const gainRef = useRef(combinedGain);
  gainRef.current = combinedGain;
  const rateRef = useRef(transport.playbackRate);
  rateRef.current = transport.playbackRate;
  const playingRef = useRef(transport.playing);
  playingRef.current = transport.playing;

  // Per-deck seeded matrix so deck A and deck B don't look like mirrors of
  // each other. Both matrix and mask are stable across the component's life.
  const matrix = useMemo(
    () => generateMatrix(GRID_ROWS, GRID_COLS, deck === 'a' ? 1 : 7919),
    [deck],
  );
  const mask = useMemo(
    () => buildDiscMask(GRID_ROWS, GRID_COLS, CHAR_ASPECT),
    [],
  );

  useEffect(() => {
    let raf = 0;
    // Current clockwise rotation angle, radians. Grows over time while the
    // deck is playing; modded by 2π to stay numerically stable.
    let angle = 0;
    let last = performance.now();

    // Pre-compute disc geometry once. The display cell at (r, c) has a
    // visual offset of ((c - cx) × aspect, r - cy) from the disc centre.
    const cx = (GRID_COLS - 1) / 2;
    const cy = (GRID_ROWS - 1) / 2;

    const tick = (now: number) => {
      const dt = (now - last) / 1000;
      last = now;
      if (playingRef.current) {
        // Clockwise = positive angle in screen-y-down coordinates.
        angle += BASE_RADIANS_PER_SEC * rateRef.current * dt;
        if (angle >= TAU) angle %= TAU;
      }
      // R(-angle) takes a display vector back to its source position. Pre-
      // compute sin/cos once per frame — that's the only trig work; the
      // per-cell sampling below is plain arithmetic.
      const cosA = Math.cos(angle);
      const sinA = Math.sin(angle);
      const g = gainRef.current;
      const node = matrixRef.current;
      if (node) {
        // Single string build keeps GC pressure low — one allocation per
        // frame instead of GRID_ROWS+ array pushes.
        let out = '';
        for (let r = 0; r < GRID_ROWS; r++) {
          const maskRow = mask[r];
          const dyV = r - cy;
          for (let c = 0; c < GRID_COLS; c++) {
            if (!maskRow[c]) {
              // Outside the disc — render a normal space, which collapses
              // visually to nothing inside `<pre>`.
              out += ' ';
              continue;
            }
            // Display offset in *visual* space (apply Courier aspect to x).
            const dxV = (c - cx) * CHAR_ASPECT;
            // Rotate the display vector by -angle to find the source point
            // it was originally drawn from. This is the standard inverse
            // rotation for a 2-D clockwise spin in screen coordinates:
            //   src_x =  dx · cos θ + dy · sin θ
            //   src_y = -dx · sin θ + dy · cos θ
            const srcDxV = dxV * cosA + dyV * sinA;
            const srcDyV = -dxV * sinA + dyV * cosA;
            // Back to matrix coords (undo the aspect on x) and round to the
            // nearest cell. Source point distance from centre is preserved
            // by rotation, so the resulting (sr, sc) is always inside the
            // grid — a defensive clamp protects against fp-precision blips
            // at the boundary.
            let sc = Math.round(cx + srcDxV / CHAR_ASPECT);
            let sr = Math.round(cy + srcDyV);
            if (sc < 0) sc = 0;
            else if (sc >= GRID_COLS) sc = GRID_COLS - 1;
            if (sr < 0) sr = 0;
            else if (sr >= GRID_ROWS) sr = GRID_ROWS - 1;
            const cell = matrix[sr][sc];
            // Random-noise scattered erase: a cell only renders its glyph
            // when its (stable) noise falls under the current density.
            out += cell.noise < g ? cell.char : '\u00A0';
          }
          if (r < GRID_ROWS - 1) out += '\n';
        }
        node.textContent = out;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [matrix, mask]);

  if (!info) return null;

  const handleUnload = () => unloadDeck(deck);

  return (
    <div className={`platter platter--${deck}`}>
      <div className="platter__label">
        <div className="platter__label-row">
          <span className="platter__deck">deck {deck.toUpperCase()}</span>
          <button
            type="button"
            className="platter__eject"
            onClick={handleUnload}
            title={`unload deck ${deck.toUpperCase()}`}
            aria-label={`unload deck ${deck.toUpperCase()}`}
          >
            ⏏
          </button>
        </div>
        <span className="platter__title" title={info.title}>
          {info.title}
        </span>
        <span className="platter__bpm">
          {Math.round(info.bpm)} BPM
          {Math.abs(transport.playbackRate - 1) > 0.001 && (
            <span className="platter__rate">
              {' · '}
              {transport.playbackRate.toFixed(2)}×
            </span>
          )}
        </span>
      </div>

      <div className="platter__disc-wrap">
        <pre ref={matrixRef} className="platter__matrix" aria-hidden />
      </div>

      {/* Per-stem readout. Colour swatches are gone — stem identity is no
          longer encoded in the matrix, so they were just visual noise. */}
      <div className="platter__legend">
        {STEM_NAMES.map((stem) => {
          const ui = stems[stem];
          const pct = ui.muted ? 0 : Math.round(ui.volume * 100);
          return (
            <div
              key={stem}
              className={`platter__legend-row ${ui.muted ? 'is-muted' : ''}`}
            >
              <span className="platter__legend-name">{stem}</span>
              <span className="platter__legend-pct">
                {ui.muted ? 'M' : `${pct}`}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
