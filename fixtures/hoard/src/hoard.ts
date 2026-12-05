/** Keeps a block of 4 MB for each of the first `steps` steps, at most 48 of them. */
export function hoard(kept: Buffer[], steps: number): number {
  for (let step = 0; step < steps; step++) {
    if (kept.length < 48) kept.push(Buffer.alloc(4 * 1024 * 1024, 1))
  }
  return kept.length
}
