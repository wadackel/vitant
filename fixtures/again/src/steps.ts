/** Steps up to three, never further down than a bound. */
export function steps(): number {
  let i = 0
  while (i < 3 && i > -100_000) i++
  return i
}
