// The palette people (and shift types) are coloured from, and the one rule
// that picks a colour for someone new (#133).
//
// 15 colours that look clearly different from each other: they vary in hue
// and lightness rather than stepping one pastel tone around the colour wheel.
// They're ordered so that the first few, which a small team uses, are the
// most different from each other. Each clears WCAG AAA (7:1) against the
// near-black chip text (client/src/contrast.ts CHIP_INK), so safeBg leaves
// them as they are.
export const PALETTE: readonly string[] = [
  '#e7968d', // coral
  '#2dcfe1', // cyan
  '#dcdc5b', // citron
  '#a9a1f2', // periwinkle
  '#1dc984', // emerald
  '#e29d36', // amber
  '#f7c5e8', // blush
  '#c6e4b9', // sage
  '#ed7ee1', // orchid
  '#f3d6aa', // sand
  '#5aafe7', // azure
  '#88b545', // olive green
  '#75ebd4', // aqua
  '#b8a86b', // khaki
  '#e5ab85', // apricot
];

/**
 * The colour for someone new, given the colours others already have: the
 * first palette colour no one uses; once all are taken, the least-used one,
 * ties going to palette order. Colours outside the palette count for nothing.
 */
export function pickColor(inUse: readonly string[]): string {
  const uses = new Map(PALETTE.map((c) => [c, 0]));
  for (const c of inUse) {
    const key = c.toLowerCase();
    const n = uses.get(key);
    if (n !== undefined) uses.set(key, n + 1);
  }
  let best = PALETTE[0];
  for (const c of PALETTE) if (uses.get(c)! < uses.get(best)!) best = c;
  return best;
}
