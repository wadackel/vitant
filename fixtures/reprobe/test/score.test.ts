import { expect, it } from 'vitest'
import { remember, score } from '../src/score'

// Tried with `n > 0` as `true`, a test leaves a number behind, and the next
// test fails with no mutant on: the worker stops there and the tests after
// it are left without their run.
it('runs', () => {
  expect(remember(0)).toBe(0)
  expect(typeof score(6, 7)).toBe('number')
})

it('runs again', () => {
  expect(remember(0)).toBe(0)
  expect(typeof score(2, 3)).toBe('number')
})

it('small', () => {
  expect(remember(0)).toBe(0)
  expect(score(2, 3)).toBe(10)
})

it('large', () => {
  expect(remember(0)).toBe(0)
  expect(score(6, 7)).toBe(19)
})
