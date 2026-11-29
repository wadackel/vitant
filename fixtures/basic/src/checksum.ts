export function checksum(values: number[]): number {
  let sum = 0
  for (const value of values) sum = (sum * 31 + value) % 1000003
  return sum
}
