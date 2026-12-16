import type { Mutant } from '../../src/mutate/instrument.ts'
import type { Runtime } from '../../src/session.ts'

/** Turns the mutant with this id on in the runtime, as a try does, and every other off; -1 for none. */
export function turnOn(runtime: Runtime, mutants: readonly Pick<Mutant, 'id' | 'site'>[], id: number): void {
  runtime.a = id
  runtime.q.fill(0)
  if (id < 0) return
  const mutant = mutants.find((candidate) => candidate.id === id)!
  runtime.q[mutant.site] = id - mutants.find((candidate) => candidate.site === mutant.site)!.id + 1
}
