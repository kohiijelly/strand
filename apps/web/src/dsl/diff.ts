// diff.ts — coarse diff between two GraphSpecs.
//
// The engine already does a structural per-stem op-list compare inside
// applyGraph() to decide which stems to rebuild. This module exists for the
// UI side: deciding whether anything changed at all (so we can flash the
// editor green or skip work), and for future use in animation cues.

import type { GraphSpec } from '../audio/graph';
import { DECK_KEYS, STEM_NAMES, type DeckKey, type StemName } from '../audio/stems';

export type SpecDiff = {
  /** Stems whose op chain differs between old and new, by deck. */
  changedStems: Array<{ deck: DeckKey; stem: StemName }>;
  /** True iff at least one stem changed (or mix routes / events did). */
  anyChange: boolean;
};

export function diffSpecs(a: GraphSpec, b: GraphSpec): SpecDiff {
  const changedStems: Array<{ deck: DeckKey; stem: StemName }> = [];
  for (const deck of DECK_KEYS) {
    for (const stem of STEM_NAMES) {
      if (!opsEqual(a.decks[deck].stems[stem], b.decks[deck].stems[stem])) {
        changedStems.push({ deck, stem });
      }
    }
  }
  const mixChanged = !opsEqual(a.mix ?? [], b.mix ?? []);
  const eventsChanged = !opsEqual(a.events, b.events);
  return {
    changedStems,
    anyChange: changedStems.length > 0 || mixChanged || eventsChanged,
  };
}

function opsEqual(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}
