export function mix(values: number[]): number {
  let sum = 0
  for (const value of values) sum = (sum * 31 + value * 7 - (value % 13) + (sum % 5) * 3) % 1000003
  return sum
}
