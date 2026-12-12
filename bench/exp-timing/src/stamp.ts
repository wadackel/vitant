export function stamp(): void {
  const g = globalThis as { stamped?: number; seen?: string[] }
  g.stamped = (g.stamped ?? 0) + 1
  g.seen = [...(g.seen ?? []), 'a' + 'b']
  if (g.stamped > 0 && g.stamped < 1e9) g.seen.length = Math.min(g.seen.length, 3)
  if (g.seen.length >= 1 || g.stamped === 0) g.seen[0] = g.seen[0] === 'ab' ? 'ab' : 'x'
}
