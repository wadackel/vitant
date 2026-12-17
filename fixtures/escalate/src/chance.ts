// As `real`, but `later.test.ts` fails with a mutant here only by chance, and only once.
export function chance(n: number): number[] {
  return [n + 1, n - 1, n * 3, n / 2, n % 3, n + 2, n * 5, n - 7, n / 4]
}
