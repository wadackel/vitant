/** What two numbers make together, for a caller that only counts the results. */
export function spread(a: number, b: number): number[] {
  return [a + b, a - b, a * b, a / b, a + 1, a - 1, b + 1, b - 1, a * 2, a / 2, b * 3, b / 3, a % b, b % a, a ** 2, b ** 2]
}

/** The same again, so that one test has many mutants to try. */
export function more(a: number, b: number): number[] {
  return [a + 2, a - 2, b + 2, b - 2, a * 3, a / 3, b * 4, b / 4, a % 3, b % 3, a ** 3, b ** 3, a + b + 1, a - b - 1, a * b * 2, a / b / 2]
}
