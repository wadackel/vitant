import { expect, it } from 'vitest'
import { count, tokens } from '../src/tokens'

// Checks what it gets the first time it splits the text, which `[...kept]` as
// `[]` leaves as it is: with that mutant it fails only where it has run before
// in the process, and passes in the run of its file and in a copy of a worker
// made before it. It goes through more of the source than the other file, and
// so is the nearest to its mutants.
it('splits a text into words', () => {
  const words = tokens('to be or not')
  tokens('to be or not')
  expect(words).toEqual(['to', 'be', 'or', 'not'])
})

it('counts words', () => {
  expect(count('one two')).toBe(2)
})
