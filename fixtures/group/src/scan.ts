// The nested quantifier backtracks for ever on a run of `a` that does not
// match, in the regular expression engine, where no loop guard of this tool
// can end it: only the watchdog stops it.
export function matches(text: string, strict: boolean): boolean {
  if (strict) return /^(a+)+$/.test(text)
  return /^a+$/.test(text)
}

export function double(n: number): number {
  return n * 2
}
