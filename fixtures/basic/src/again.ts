export function bump(value: number): number {
  return value + 1
}

export function reached(tries: number, wanted: number): boolean {
  return tries >= wanted
}
