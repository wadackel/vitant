// The tests but `slow.test.ts`'s go round this ten times: a test that loops
// less and reaches few sites tries its mutants one at a time, see `groupable`.
export function spin(): number {
  let turns = 0
  while (turns < 10) turns += 1
  return turns
}
