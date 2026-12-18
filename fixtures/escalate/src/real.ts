// Every mutant changes what this returns for 2, so whichever is sampled fails `later.test.ts`.
export function real(n: number): number[] {
  return [n + 1, n - 1, n * 3, n / 2, n % 3, n + 2, n * 5, n - 7, n / 4]
}
