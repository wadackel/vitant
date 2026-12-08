import { describe, expect, it } from 'vitest'
import { spent, untaken } from '../src/runtime/claims.ts'
import type { RoundPlan, WholeJob } from '../src/session.ts'

const file = '/project/src/a.test.ts'

/** A round in which `file` has one driven test with two chunks of tries. */
function round(more: Partial<Pick<RoundPlan, 'probe' | 'measure' | 'whole'>> = {}): Pick<RoundPlan, 'probe' | 'measure' | 'driven' | 'tests' | 'whole'> {
  return {
    probe: {},
    measure: [],
    driven: { [file]: ['t1'] },
    tests: { t1: { mutants: [1, 2, 3], chunk: 2, baselineMs: 1, baselineLoops: 0 } },
    whole: {},
    ...more,
  }
}

const takenOf = (...names: string[]) => (name: string) => names.includes(name)
const open = () => true

describe('untaken', () => {
  it('holds while any chunk of a test is unclaimed', () => {
    const planned = round().tests.t1
    expect(untaken(planned, 't1', takenOf('t1.0'))).toBe(true)
    expect(untaken(planned, 't1', takenOf('t1.0', 't1.1'))).toBe(false)
  })

  it('holds for a test to learn its mutants until it is claimed by name', () => {
    const planned = { chunk: 1, baselineMs: 1, baselineLoops: 0 }
    expect(untaken(planned, 't1', takenOf())).toBe(true)
    expect(untaken(planned, 't1', takenOf('t1'))).toBe(false)
  })
})

describe('spent', () => {
  it('holds once every chunk of the file is claimed', () => {
    expect(spent(round(), file, takenOf('t1.0'), open)).toBe(false)
    expect(spent(round(), file, takenOf('t1.0', 't1.1'), open)).toBe(true)
  })

  it('does not hold while a run of the whole file is open and unclaimed', () => {
    const plan = round({ whole: { [file]: [{ id: 7 } as WholeJob] } })
    expect(spent(plan, file, takenOf('t1.0', 't1.1'), open)).toBe(false)
    expect(spent(plan, file, takenOf('t1.0', 't1.1'), () => false)).toBe(true)
    expect(spent(plan, file, takenOf('t1.0', 't1.1', 'whole.7'), open)).toBe(true)
  })

  it('does not hold for a file whose tests are probed by any process that takes it', () => {
    expect(spent(round({ probe: { [file]: [] } }), file, takenOf('t1.0', 't1.1'), open)).toBe(false)
  })

  it('holds for a file whose pass is one worker’s once that pass is claimed', () => {
    const plan = round({ probe: { [file]: [] }, measure: ['/project/src/other.test.ts', file] })
    expect(spent(plan, file, takenOf('t1.0', 't1.1'), open)).toBe(false)
    expect(spent(plan, file, takenOf('t1.0', 't1.1', 'measure.1'), open)).toBe(true)
    expect(spent(plan, file, takenOf('t1.0', 'measure.1'), open)).toBe(false)
  })

  it('does not hold for a file with no driven test', () => {
    expect(spent({ ...round(), driven: {} }, file, takenOf('t1.0', 't1.1'), open)).toBe(false)
  })
})
