/** The microseconds past a time given in milliseconds: one more than as many. */
export function microseconds(ms: number): number {
  return ms * 1000 + 1
}
