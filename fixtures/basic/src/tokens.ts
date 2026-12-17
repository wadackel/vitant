const known = new Map<string, string[]>()

/** The words of a text, split once per text in a process; each caller gets a copy of its own. */
export function tokens(text: string): string[] {
  const kept = known.get(text)
  if (kept) return [...kept]
  const split = text.split(' ')
  known.set(text, split)
  return [...split]
}

/** How many words a text has. */
export function count(text: string): number {
  return tokens(text).length
}
