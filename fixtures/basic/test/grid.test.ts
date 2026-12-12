import { describe, expect, it } from 'vitest'
import { columns } from '../src/grid'

// Laid out in the describe body, as element-plus mounts a component there:
// the test runs with what a mutant did as the file loaded. It takes longer
// than a first-round worker lets a test try mutants in passing, so it is in
// the rounds after that a test of the file would try them.
describe('a grid laid out as the file loads', () => {
  const laid = columns(3)

  it('has its columns two apart', async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(laid).toEqual([0, 2, 4])
    expect(columns(2)).toEqual([0, 2])
  })
})
