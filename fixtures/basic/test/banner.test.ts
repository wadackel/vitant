import { setTimeout as sleep } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { banner, label, prepare } from '../src/banner'

// The second test fails where this one is skipped, so the file is replayed:
// a process that drives a later test runs every test before it first.
it('prepares the labels', () => {
  prepare()
  expect(label(3)).toBe('big')
})

// The waits make these tests whose tries come after the first round.
it('labels a small number', async () => {
  await sleep(25)
  expect(label(1)).toBe('small')
})

it('waits a while', async () => {
  await sleep(60)
})

// Cannot run twice in one process: each process has one try of it that
// counts, and once one has found that, the processes after it copy
// themselves before it for each of its tries rather than each running the
// tests before it again. It needs the labels prepared, so a process that
// skips the first test fails it and the file's processes replay from the
// start; and it passes with some mutants, after which a process's next try
// of it fails whatever is on.
it('prints the banner once', async () => {
  await sleep(130)
  expect(banner(3, 'x')).toBe('x:6:odd')
})
