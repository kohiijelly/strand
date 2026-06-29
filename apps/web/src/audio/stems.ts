// Shared stem-name constants. Source of truth for the four stems Strand
// supports; every layer (api client, engine, store, UI) imports from here so a
// typo can't sneak past TypeScript.

export const STEM_NAMES = ['vocals', 'drums', 'bass', 'other'] as const;
export type StemName = (typeof STEM_NAMES)[number];

// Stem colour key for the UI. The "Green Tech" palette keeps all four hues
// inside the green family so the platter reads as a coherent phosphor object,
// but the luma + chroma steps stay wide enough to be distinguishable.
export const STEM_COLORS: Record<StemName, string> = {
  vocals: '#c5ff8a',
  drums: '#52ff80',
  bass: '#00e36f',
  other: '#00c2a8',
};

// Two decks, named the same way they appear in user code: `a` and `b`.
export const DECK_KEYS = ['a', 'b'] as const;
export type DeckKey = (typeof DECK_KEYS)[number];

export function otherDeck(d: DeckKey): DeckKey {
  return d === 'a' ? 'b' : 'a';
}
