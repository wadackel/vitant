// With `careful` the check waits 200 ms by the clock, past the test's limit:
// Vitest fails the test as timed out once it returns. Spent on the CPU, as a
// backtracking regex, the time comes near a try's limit on a slow runner.
export function check(text: string, careful: boolean): boolean {
  if (careful) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
  // The test's ten turns, see `groupable`, are taken here and not in `spin`:
  // a mutant of the same function never shares a group with the one above,
  // and one of spin's loops for good.
  let matched = false
  for (let turn = 0; turn < 10; turn++) matched = /^a+$/.test(text)
  return matched
}

let calls = ''

// What it writes down no test reads: its mutants pass beside the one above.
export function half(n: number): number {
  calls += 'h'
  return n / 2
}
