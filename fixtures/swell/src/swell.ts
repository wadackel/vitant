/** A list of blocks of 1 MB, one for every 4 MB asked for. */
export function swell(mb: number): Buffer[] {
  return Array.from({ length: mb / 4 }, () => Buffer.alloc(1024 * 1024, 1))
}
