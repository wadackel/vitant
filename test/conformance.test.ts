import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { expect, it } from 'vitest'

const root = path.join(import.meta.dirname, '..')

// The full check runs by hand against a clone of test262 and takes hours, so
// nothing else would show the check itself breaking: a few of its tests kept
// here do.
it('runs a few test262 tests as they are, instrumented, and with mutants on, and finds them alike', () => {
  const run = spawnSync(process.execPath, [path.join(root, 'bench/conformance.ts'), path.join(root, 'fixtures/test262')], {
    env: { ...process.env, CONFORMANCE_MUTANTS: '3' },
    encoding: 'utf8',
    timeout: 60_000,
  })
  const counts = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '{}')
  expect(counts, run.stdout + run.stderr).toEqual({ same: 8, different: 0, skipped: 0, unparsed: 0, uninstrumented: 0, crashed: 0 })
  expect(run.status).toBe(0)
}, 60_000)
