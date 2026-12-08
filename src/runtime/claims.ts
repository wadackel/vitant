// What a round's processes have left of its work, read from the claims
// they make in the session's claims directory: a planned test's chunks of
// tries, the pass of a file that is one worker's, and runs of whole files.

import type { PlannedTest, RoundPlan, WholeJob } from '../session.ts'

/** Whether a planned test still has work for a worker that reaches it; `taken` says whether a claim of that name was made. */
export function untaken(planned: PlannedTest | undefined, testId: string, taken: (name: string) => boolean): boolean {
  if (!planned) return false
  if (!planned.mutants) return !taken(testId)
  const chunks = Math.ceil(planned.mutants.length / planned.chunk)
  for (let index = 0; index < chunks; index++) if (!taken(`${testId}.${index}`)) return true
  return false
}

/**
 * Whether the file has nothing left for a process that takes it: every
 * try of its tests is taken, it has no test such a process would probe,
 * and no run of it that `open` says is still to be made is unclaimed. The
 * round gives a file as many processes as its tries would keep busy, but
 * each process claims chunk after chunk while any is left: on headlamp 26
 * processes made every try of `storybook.test.tsx` in a round, and 238 more
 * loaded it after them, 9 s each, to find none.
 */
export function spent(
  plan: Pick<RoundPlan, 'probe' | 'measure' | 'driven' | 'tests' | 'whole'>,
  file: string,
  taken: (name: string) => boolean,
  open: (job: WholeJob) => boolean,
): boolean {
  // The tests left to probe are not listed, only those that were probed.
  // Where the file's pass is one worker's, a process that does not claim it
  // probes nothing: counted as left once claimed, it had every later process
  // load headlamp's `storybook.test.tsx` in a round that measured it, 338 to
  // 533 loads of 6 to 9 s each for nothing.
  if (file in plan.probe) {
    const measure = plan.measure.indexOf(file)
    if (measure === -1 || !taken(`measure.${measure}`)) return false
  }
  const tests = plan.driven[file]
  if (!tests || tests.some((id) => untaken(plan.tests[id], id, taken))) return false
  return !(plan.whole[file] ?? []).some((job) => !taken(`whole.${job.id}`) && open(job))
}
