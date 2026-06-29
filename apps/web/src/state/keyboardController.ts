// keyboardController.ts — Live DJ keyboard controller.
//
// Why we don't lean on native key-repeat:
//   OSes emit a single keydown, wait ~500 ms, then start repeating at
//   roughly the user's typematic rate. That delay is intolerable for live
//   stem control — the slider would jump on the first press, sit still for
//   half a second, then start crawling. So we ignore key-repeat entirely
//   (e.repeat === true keydowns are dropped) and instead drive everything
//   from a single requestAnimationFrame loop that reads our own held-key
//   registry every frame.
//
// Mapping (per the user spec):
//
//   Deck A (left hand)
//     Vocals  Q ↑   A ↓   Z mute
//     Drums   W ↑   S ↓   X mute
//     Bass    E ↑   D ↓   C mute
//     Other   R ↑   F ↓   V mute
//
//   Deck B (right hand)
//     Vocals  U ↑   J ↓   M mute
//     Drums   I ↑   K ↓   , mute
//     Bass    O ↑   L ↓   . mute
//     Other   P ↑   ; ↓   / mute
//
//   Global
//     ← crossfader nudge towards A
//     → crossfader nudge towards B
//     Shift (held with anything above) → fine mode (5× slower)
//
// Update rates are per-frame, not per-second. At 60 fps:
//   normal = 0.01/frame   → 0.6 s to slide 0 → 1
//   fine   = 0.002/frame  → 3.0 s to slide 0 → 1

import type { DeckKey, StemName } from '../audio/stems';
import { useAppStore } from './store';

const NORMAL_STEP = 0.01;
const FINE_STEP = 0.002;
const CROSSFADER_STEP = 0.015; // a little snappier so the ~2 s sweep feels right

// --------------------------------------------------------------------------
// Key tables
// --------------------------------------------------------------------------

type SliderKey = { deck: DeckKey; stem: StemName; dir: 1 | -1 };
type MuteKey = { deck: DeckKey; stem: StemName };

const SLIDER_KEYS: Record<string, SliderKey> = {
  // Deck A — left hand
  q: { deck: 'a', stem: 'vocals', dir: 1 },
  a: { deck: 'a', stem: 'vocals', dir: -1 },
  w: { deck: 'a', stem: 'drums', dir: 1 },
  s: { deck: 'a', stem: 'drums', dir: -1 },
  e: { deck: 'a', stem: 'bass', dir: 1 },
  d: { deck: 'a', stem: 'bass', dir: -1 },
  r: { deck: 'a', stem: 'other', dir: 1 },
  f: { deck: 'a', stem: 'other', dir: -1 },
  // Deck B — right hand
  u: { deck: 'b', stem: 'vocals', dir: 1 },
  j: { deck: 'b', stem: 'vocals', dir: -1 },
  i: { deck: 'b', stem: 'drums', dir: 1 },
  k: { deck: 'b', stem: 'drums', dir: -1 },
  o: { deck: 'b', stem: 'bass', dir: 1 },
  l: { deck: 'b', stem: 'bass', dir: -1 },
  p: { deck: 'b', stem: 'other', dir: 1 },
  ';': { deck: 'b', stem: 'other', dir: -1 },
};

const MUTE_KEYS: Record<string, MuteKey> = {
  z: { deck: 'a', stem: 'vocals' },
  x: { deck: 'a', stem: 'drums' },
  c: { deck: 'a', stem: 'bass' },
  v: { deck: 'a', stem: 'other' },
  m: { deck: 'b', stem: 'vocals' },
  ',': { deck: 'b', stem: 'drums' },
  '.': { deck: 'b', stem: 'bass' },
  '/': { deck: 'b', stem: 'other' },
};

const CROSSFADER_KEYS = new Set(['arrowleft', 'arrowright']);

/** Every key we own. Used to decide whether to preventDefault on a keydown. */
const ALL_OWNED_KEYS = new Set<string>([
  ...Object.keys(SLIDER_KEYS),
  ...Object.keys(MUTE_KEYS),
  ...CROSSFADER_KEYS,
]);

// --------------------------------------------------------------------------
// State
// --------------------------------------------------------------------------

const held = new Set<string>();
let rafId: number | null = null;

// --------------------------------------------------------------------------
// Lifecycle — install once, idempotent.
// --------------------------------------------------------------------------

let installed = false;

export function installKeyboardController(): void {
  if (installed) return;
  installed = true;
  window.addEventListener('keydown', onKeyDown, { capture: false });
  window.addEventListener('keyup', onKeyUp, { capture: false });
  // If the page loses focus mid-press (alt-tab, focus jump), the keyup may
  // never fire. Flush on blur so the user doesn't come back to a stuck key.
  window.addEventListener('blur', clearHeld);
  // Same hazard when the user clicks into the editor while holding a key —
  // we'll stop getting keydowns but never see the keyup, leaving the loop
  // running on a phantom press. `focusin` fires for any descendant gaining
  // focus, including Monaco's hidden textarea.
  document.addEventListener('focusin', (e) => {
    const t = e.target as HTMLElement | null;
    if (t && isTextEntry(t)) clearHeld();
  });
}

function onKeyDown(e: KeyboardEvent): void {
  if (shouldIgnoreEvent(e)) return;
  const key = normalizeKey(e);
  // Shift is a modifier — track it whenever it's pressed, regardless of
  // what else the user is doing. We don't preventDefault on it because
  // shift+anything-else is still common for normal browser shortcuts.
  if (key === 'shift') {
    held.add('shift');
    return;
  }
  if (!ALL_OWNED_KEYS.has(key)) return;
  e.preventDefault();
  // Drop OS-level key-repeat — we'll keep the value moving via RAF instead.
  if (e.repeat) return;

  // Mute keys are edge-triggered: toggle once on press, ignore until release.
  const mute = MUTE_KEYS[key];
  if (mute) {
    // Only fire if the deck is loaded so we don't no-op-toggle ghost state.
    const store = useAppStore.getState();
    if (store.decks[mute.deck]) {
      store.toggleStemMute(mute.deck, mute.stem);
    }
    return;
  }

  // Slider / crossfader keys: just track that they're held; the RAF loop
  // does the work.
  held.add(key);
  ensureLoopRunning();
}

function onKeyUp(e: KeyboardEvent): void {
  const key = normalizeKey(e);
  held.delete(key);
  // The loop will notice on its next iteration and self-stop if nothing
  // remains held.
}

function clearHeld(): void {
  held.clear();
}

// --------------------------------------------------------------------------
// The RAF loop — single source of truth for every continuous control.
// --------------------------------------------------------------------------

function ensureLoopRunning(): void {
  if (rafId !== null) return;
  rafId = requestAnimationFrame(tick);
}

function tick(): void {
  // We always read shift through the live event flag on the document, which
  // stays accurate even if Shift is pressed before any owned key. Tracking
  // it through our own keydown listener would miss this case.
  const slow = held.has('shift');
  const step = slow ? FINE_STEP : NORMAL_STEP;
  const xfadeStep = slow ? CROSSFADER_STEP * (FINE_STEP / NORMAL_STEP) : CROSSFADER_STEP;

  const store = useAppStore.getState();

  // ----- per-stem sliders ----- //
  // Aggregate up/down per (deck, stem) — if both ↑ and ↓ are held, net 0.
  // This lets the user "anchor" a slider by holding both keys.
  const deltas = new Map<string, number>();
  for (const key of held) {
    const slider = SLIDER_KEYS[key];
    if (!slider) continue;
    const slot = `${slider.deck}.${slider.stem}`;
    deltas.set(slot, (deltas.get(slot) ?? 0) + slider.dir * step);
  }
  for (const [slot, delta] of deltas) {
    if (delta === 0) continue;
    const [deckKey, stemName] = slot.split('.') as [DeckKey, StemName];
    if (!store.decks[deckKey]) continue; // deck not loaded
    const current = store.stems[deckKey][stemName].volume;
    const next = clamp01(current + delta);
    if (next !== current) {
      store.nudgeStemVolume(deckKey, stemName, next);
    }
  }

  // ----- crossfader ----- //
  let xfadeDir = 0;
  if (held.has('arrowleft')) xfadeDir -= 1;
  if (held.has('arrowright')) xfadeDir += 1;
  if (xfadeDir !== 0) {
    const cur = store.crossfader;
    const next = Math.max(-1, Math.min(1, cur + xfadeDir * xfadeStep));
    if (next !== cur) store.setCrossfader(next);
  }

  // Stop the loop if nothing remains pressed. Picking this up next frame is
  // wasteful, so we check at the bottom of the current tick.
  if (held.size === 0 || !hasContinuousKey()) {
    rafId = null;
    return;
  }
  rafId = requestAnimationFrame(tick);
}

function hasContinuousKey(): boolean {
  for (const key of held) {
    if (SLIDER_KEYS[key] || CROSSFADER_KEYS.has(key)) return true;
  }
  return false;
}

// --------------------------------------------------------------------------
// Helpers
// --------------------------------------------------------------------------

function clamp01(n: number): number {
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

function normalizeKey(e: KeyboardEvent): string {
  // e.key is already what we want for letters (lowercase via toLowerCase),
  // punctuation (',', '.', '/', ';'), and arrows ('ArrowLeft', 'ArrowRight').
  // We also track 'Shift' for fine mode.
  const k = e.key;
  if (k === 'Shift') return 'shift';
  if (k.startsWith('Arrow')) return k.toLowerCase();
  return k.toLowerCase();
}

/** Strict focus guard.
 *
 *  The DJ controls fire ONLY when focus is on document body / a non-editable
 *  UI element. Any kind of text-entry context — native text inputs, the URL
 *  bar, the Monaco editor (which renders a div tree with `role="textbox"`
 *  and a hidden textarea), or any contenteditable element — gets a clean
 *  pass-through. This is what lets the user paste a URL, type a stem name
 *  in the search box, or write `drums.lowpass(800)` in the editor without
 *  the platter rings suddenly fading.
 *
 *  We consult e.target first (the element the event fired on) and fall back
 *  to document.activeElement for synthesized events where target may be the
 *  window. */
function shouldIgnoreEvent(e: KeyboardEvent): boolean {
  const target = e.target as HTMLElement | null;
  const active = document.activeElement as HTMLElement | null;
  // If the body or html is focused, there's nothing to guard against.
  if (
    !target ||
    target === document.body ||
    target === document.documentElement
  ) {
    if (!active || active === document.body || active === document.documentElement) {
      return false;
    }
  }
  // Walk both candidates; if either looks like text-entry, bail.
  for (const candidate of [target, active]) {
    if (!candidate) continue;
    if (isTextEntry(candidate)) return true;
  }
  return false;
}

function isTextEntry(el: HTMLElement): boolean {
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable) return true;
  // ARIA: any element advertised as a textbox is treated as text-entry.
  if (el.getAttribute('role') === 'textbox') return true;
  // Monaco renders a `<div class="monaco-editor">` ancestor over its hidden
  // textarea; the textarea catches typing, but events may bubble to ancestors
  // depending on which keys are pressed. Block the whole subtree.
  if (el.closest('.monaco-editor')) return true;
  // Generic contenteditable-true ancestor.
  if (el.closest('[contenteditable="true"]')) return true;
  return false;
}
