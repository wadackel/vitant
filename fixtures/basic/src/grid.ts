export function columns(count: number): number[] {
  return Array.from({ length: count }, (_, index) => index * 2)
}
