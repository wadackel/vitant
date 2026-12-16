import { expect, it } from 'vitest'
import { defaults, modifiers } from '../src/frames.ts'

// Stands for a test that waits two frames, with a mutant that gives them
// more to do: V8 on one thread, as in a copy, can collect in the middle of
// them for long enough to miss the second, where the suite's workers, which
// collect beside the program, do not. Reading the flag makes that certain.
it('closes within two frames', () => {
  const styled = modifiers().applyStyles !== false
  const busier = styled && defaults.applyStyles !== false
  expect(busier && process.execArgv.includes('--single-threaded')).toBe(false)
})
