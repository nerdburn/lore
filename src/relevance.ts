/**
 * Which remembered items a batch of new material could be about, by the
 * words they share. No model call: this decides what a fold pays to read,
 * so it has to be free and the same on every run.
 *
 * A word counts for more the fewer items use it (a customer's name, a
 * screen, an error code), so everyday project vocabulary does not pull
 * every item in. An item needs two shared words to rank at all.
 */

const STOP = new Set(
  ('the and for that this with from have has had not but are was were will would should could can may might must been being ' +
    'they them their there here what when where which who whom why how into onto over under about after before again also any all ' +
    'each every some such than then too very just only our ours your yours you his her its him she out off per via new use used using ' +
    'need needs want wants make made does did done doing get got one two https http www com').split(' '),
)

/** Distinct words of three characters or more, lower-cased, without the commonest English ones. */
export function terms(text: string): Set<string> {
  const found = new Set<string>()
  for (const word of text.toLowerCase().match(/[a-z0-9][a-z0-9'-]{2,}/g) ?? []) if (!STOP.has(word)) found.add(word)
  return found
}

export interface Ranked { id: string; score: number }

/**
 * Items ordered by how much they share with `material`, best first; items
 * sharing fewer than two words are left out.
 */
export function rankByOverlap(items: { id: string; text: string }[], material: string): Ranked[] {
  const inMaterial = terms(material)
  if (inMaterial.size === 0 || items.length === 0) return []
  const itemTerms = items.map((i) => terms(i.text))
  const uses = new Map<string, number>()
  for (const set of itemTerms) for (const t of set) uses.set(t, (uses.get(t) ?? 0) + 1)
  const ranked: Ranked[] = []
  items.forEach((item, n) => {
    let score = 0
    let shared = 0
    for (const t of itemTerms[n]) {
      if (!inMaterial.has(t)) continue
      shared++
      score += Math.log(1 + items.length / (uses.get(t) ?? 1))
    }
    // A long item shares more words by size alone; damp that without erasing it.
    if (shared >= 2) ranked.push({ id: item.id, score: score / Math.sqrt(itemTerms[n].size) })
  })
  return ranked.sort((a, b) => b.score - a.score)
}

/** How many items to read whole for this much new material: 40 for a routine fold, more for a backfill. */
export function relevantCount(materialChars: number): number {
  return Math.min(400, Math.max(40, Math.round(materialChars / 750)))
}
