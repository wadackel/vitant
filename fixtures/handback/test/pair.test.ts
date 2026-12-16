import { expect, it } from 'vitest'
import { back, forth, side } from '../src/pair'

// As in `relay`: the file holds more before any try than its processes are let
// hold with `--recycle-heap-mb 64`, and each run of its test keeps 4 MB more.
const ballast = new Uint8Array(128 * 1024 * 1024).fill(1)
const kept: Uint8Array[] = []

// Every mutant but those that leave the loop running passes, so that the
// process's tries come in a row.
it('pairs', () => {
  kept.push(new Uint8Array(4 * 1024 * 1024).fill(1))
  expect(ballast[ballast.length - 1]).toBe(1)
  forth(6, 4)
  back(6, 4)
  side(6, 4)
})
