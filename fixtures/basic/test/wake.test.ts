import { createHook, executionAsyncResource } from 'node:async_hooks'
import { expect, it } from 'vitest'
import { woken } from '../src/wake.ts'

// A timer that fires while a test waits wakes the event loop, and each wake
// has Node fire the test's own timers up to 1 ms early: a test that times a
// sleep of a second, as hono's logger does, then reads 999 ms. Vitest's
// worker sets one such timer for itself; a repeating one is not the suite's.
it('sleeps with no repeating timer firing', async () => {
  let fired = 0
  const hook = createHook({
    before() {
      if (typeof (executionAsyncResource() as { _repeat?: unknown })?._repeat === 'number') fired++
    },
  }).enable()
  await new Promise((resolve) => setTimeout(resolve, 300))
  hook.disable()
  expect(woken(fired)).toBe(0)
})
