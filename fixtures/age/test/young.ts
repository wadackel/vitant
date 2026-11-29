import { expect } from 'vitest'
import { label } from '../src/label'

/**
 * Most mutants of `label` pass this, so each file's runs are copies made one
 * after another, half a second each, and a worker that hands several files
 * to copies is seconds old by its second. A worker started for the file, as
 * in a run of the suite, is a fraction of a second old as it gets here.
 */
export async function labelsWhileYoung(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 500))
  label(2)
  label(5)
  label(20)
  expect(typeof label(1)).toBe('string')
  expect(performance.now()).toBeLessThan(4000)
  expect(process.uptime()).toBeLessThan(4)
  expect(Math.abs(performance.timeOrigin + performance.now() - Date.now())).toBeLessThan(50)
}
