// With `careful` the check backtracks for a hundred milliseconds or so, past
// the test's limit and within a try's: Vitest fails the test as timed out
// once it returns.
export function check(text: string, careful: boolean): boolean {
  if (careful) return /^(a+)+$/.test(text)
  return /^a+$/.test(text)
}

let calls = ''

// What it writes down no test reads: its mutants pass beside the one above.
export function half(n: number): number {
  calls += 'h'
  return n / 2
}
