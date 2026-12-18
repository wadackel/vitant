let left = 3

/** Hands out the next ticket, waiting for one while none is left. */
export function take(): number {
  while (left === 0) {}
  return left--
}
