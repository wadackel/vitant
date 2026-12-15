export const state = { open: 0 }
let notes = ''

// Every mutant of this leaves the count off for the rest of the process, so
// the run without the mutant after one fails as well, though the test runs
// twice as it is.
export function close(): void {
  state.open--
}

export function note(): void {
  notes += 'x'
}
