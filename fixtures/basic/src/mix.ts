export function mix(values: number[]): number {
  let sum = 0
  for (const value of values) sum = ((sum << 5) - sum + value + (value >>> 3) - (sum >>> 7) + (value & 7) - (value >>> 5) + (sum & 3) - (value & 1) + (sum >>> 11)) & 0xfffff
  return sum
}
