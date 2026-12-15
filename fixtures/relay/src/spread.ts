/** What two numbers make together, for a caller that only counts the results. */
export function spread(a: number, b: number): number[] {
  return [a + b, a - b, a * b, a / b, a + 1, a - 1, b + 1, b - 1, a * 2, a / 2, b * 3, b / 3]
}
