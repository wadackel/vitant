export function score(a: number, b: number): number {
  const total = a + b
  if (total > 10 && a > 0) return total * 2 - b
  return total - 1 + a * b
}
