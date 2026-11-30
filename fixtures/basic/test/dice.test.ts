import vm from 'node:vm'
import { expect, it, vi } from 'vitest'
import { roll } from '../src/dice.ts'

// With `/` for `*` the face is the same for a die of one side. The run of
// this test without the mutant draws one number, which says nothing of the
// next: the test is to be run with that mutant, not cleared by the draw.
it('a die of one side always shows one', () => {
  expect(roll(1)).toBe(1)
})

// A mock in place of `Math.random` makes the draws the test's own: with
// `/` the face is the same for this one every time, and the run without the
// mutant may clear it. Restoring the mock puts back what was there. A
// restore after the assertion is skipped by every mutant the assertion
// fails on, and the run without it that follows then starts with the mock
// in place and fails: the test would be taken for one that cannot be re-run.
it('a die of two sides shows one for the lowest draw', () => {
  const before = Math.random
  const random = vi.spyOn(Math, 'random').mockReturnValue(0)
  try {
    expect(roll(2)).toBe(1)
  } finally {
    random.mockRestore()
  }
  expect(Math.random).toBe(before)
})

/** What a test can tell of `Math.random` without its identity or its source. */
function kind(math: Math, toString: (value: unknown) => string): unknown {
  const { value, writable, enumerable, configurable } = Object.getOwnPropertyDescriptor(math, 'random')!
  return {
    typeof: typeof value,
    name: value.name,
    length: value.length,
    keys: Reflect.ownKeys(value).map(String),
    constructs: 'prototype' in value,
    descriptor: [writable, enumerable, configurable],
    tag: toString(value),
    draws: typeof value() === 'number',
  }
}

it("Math.random is the engine's to every test, but for which function it is and its source", () => {
  const other = vm.runInNewContext('({ math: Math, toString: (value) => Object.prototype.toString.call(value) })')
  expect(kind(Math, (value) => Object.prototype.toString.call(value))).toEqual(kind(other.math, other.toString))
})
