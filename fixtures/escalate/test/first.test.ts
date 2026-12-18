import { it } from 'vitest'
import { chance } from '../src/chance'
import { real } from '../src/real'

// The nearest file of both sources, as the one with the most tests that reach them: it asserts nothing, so every mutant passes it.
it('calls both once', () => {
  real(2)
  chance(2)
})

it('calls both again', () => {
  real(3)
  chance(3)
})

it('calls both a third time', () => {
  real(4)
  chance(4)
})
