const kept: Uint8Array[] = []

/** Scores two numbers; with `keep`, keeps 64 MB for as long as the process lives. */
export function load(a: number, b: number, keep: boolean): number {
  if (keep) kept.push(new Uint8Array(64 * 1024 * 1024).fill(1))
  const total = a + b
  if (total > 10 && a > 0) return total * 2 - b
  return total - 1 + a * b
}
