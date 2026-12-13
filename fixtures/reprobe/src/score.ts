const seen = new Set<number>()

/** How many numbers above zero it has been given. */
export function remember(n: number): number {
  if (n > 0) seen.add(n)
  return seen.size
}

export function score(a: number, b: number): number {
  const total = a + b
  if (total > 10 && a > 0) return total * 2 - b
  return total - 1 + a * b
}
