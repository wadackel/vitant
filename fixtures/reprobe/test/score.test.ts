import { expect, it } from 'vitest'
import { score } from '../src/score'

it('runs', () => {
  expect(typeof score(6, 7)).toBe('number')
  expect(typeof score(2, 3)).toBe('number')
})

it('runs again', () => {
  expect(typeof score(6, 7)).toBe('number')
  expect(typeof score(2, 3)).toBe('number')
})

it('small', () => {
  expect(score(2, 3)).toBe(10)
})

it('large', () => {
  expect(score(6, 7)).toBe(19)
})
