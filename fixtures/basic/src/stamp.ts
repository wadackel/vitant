let stamped = 0

/** Stamps once per process: a second call throws, as the banner does. */
export function stamp(count: number): string {
  stamped += 1
  if (stamped > 1) throw new Error('stamped twice')
  return `${size(count)}:${count}`
}

export function size(count: number): string {
  return count > 1 ? 'many' : 'one'
}

export function unit(count: number): string {
  return count === 1 ? 'stamp' : 'stamps'
}
