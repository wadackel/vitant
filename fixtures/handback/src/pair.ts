// Three functions, so that a try can have a mutant of each on, and a loop of
// ten turns, so that the test's tries are grouped at all (see `groupable`).
export function forth(a: number, b: number): number[] {
  let turns = 0
  while (turns < 10) turns += 1
  return [a + b, a - b, a * b, a / b, a + turns, a - turns, b + 1, b - 1, a * 2, a / 2, b * 3, b / 3, a + 4, b - 4]
}

export function back(a: number, b: number): number[] {
  return [b + a, b - a, b * a, b / a, b + 2, b - 2, a + 2, a - 2, b * 4, b / 4, a * 5, a / 5, b + 6, a - 6]
}

export function side(a: number, b: number): number[] {
  return [a + 7, a - 7, b + 7, b - 7, a * 7, a / 7, b * 8, b / 8, a + 9, a - 9, b + 9, b - 9, a * b * 2, a / b / 2]
}
