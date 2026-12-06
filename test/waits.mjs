// Copies itself with the addon and watches the copy as a worker does for a
// run of a whole file, the copy's event loop waiting the way the mode says;
// prints how it ended, where lost how, and `polled` where only being woken
// kept it alive past the time it may sit still: node waits.mjs <addon> <timer | unknown | late | spins | stuck | polls | polls-late | polls-untimed | child | child-writes | children-reaped | child-idle>
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { MessageChannel } from 'node:worker_threads'

const [addonPath, mode] = process.argv.slice(2)
const addon = createRequire(import.meta.url)(addonPath)
const pair = () => new Float64Array(new SharedArrayBuffer(16))
const beat = pair()
const clock = pair()
addon.watchLoop(beat, pair(), clock)
const pid = addon.fork(fs.openSync(addonPath, 'r'))
if (pid === 0) {
  addon.watchAs(false)
  if (mode === 'timer') {
    // Waits, with nothing but a timer due, for longer than a copy may sit
    // still, once its loop has turned: the first wait after `fork` has no
    // known end, see `before_wait`.
    setImmediate(() =>
      setTimeout(() => {
        addon.done()
        addon.exit(0)
      }, 2_500),
    )
  }
  if (mode === 'unknown') {
    // Waits within its time for longer than a copy may sit still, with a
    // timer due, where libuv gives no end for the wait: it gives none while
    // descriptors are yet to be handed to the kernel, as after a child
    // process or a socket is set up, and as all of them are after `fork`.
    clock[0] = Date.now() + 60_000
    setTimeout(() => {
      addon.done()
      addon.exit(0)
    }, 4_000)
  }
  if (mode === 'spins') {
    // Goes on for good in the callback of a read, past its time.
    beat[1] = 2_000
    clock[0] = Date.now() + 1_000
    fs.readFile(addonPath, () => {
      for (;;);
    })
  }
  if (mode === 'late') {
    // Waits for what never comes, with no timer due, past its time.
    clock[0] = Date.now() + 500
    new MessageChannel().port1.on('message', () => {})
  }
  if (mode === 'polls' || mode === 'polls-late' || mode === 'polls-untimed') {
    // Sleeps 50 ms at a time in a callback, looking for a file, for longer
    // than a copy may sit still, as mikro-orm's setup does until another
    // process lets go of the lock file it holds each test file with; for
    // good past its time where late, and for good with no time where untimed.
    if (mode !== 'polls-untimed') clock[0] = Date.now() + (mode === 'polls-late' ? 1_500 : 60_000)
    const sleep = new Int32Array(new SharedArrayBuffer(4))
    const until = mode === 'polls' ? Date.now() + 2_000 : Infinity
    setImmediate(() => {
      while (Date.now() < until) {
        fs.existsSync(`${addonPath}.missing`)
        Atomics.wait(sleep, 0, 0, 50)
      }
      addon.done()
      addon.exit(0)
    })
  }
  if (mode === 'child' || mode === 'child-writes' || mode === 'children-reaped' || mode === 'child-idle') {
    // Waits for a child process, for longer than a copy may sit still, as
    // zod's `redos.test.ts` does for recheck's binary: one that works, one
    // that works a fifth of the time and writes what it found each 50 ms,
    // which wakes the copy more often than the child's work adds up, short
    // ones one after another, as a test that runs `execSync` for each case
    // does, or one that sleeps.
    clock[0] = Date.now() + 60_000
    const scripts = {
      child: 'const end = Date.now() + 2000; while (Date.now() < end);',
      'child-writes': 'const end = Date.now() + 2500; const tick = () => { const busy = Date.now() + 10; while (Date.now() < busy); console.log("."); if (Date.now() < end) setTimeout(tick, 40) }; tick()',
      'children-reaped': 'const end = Date.now() + 300; while (Date.now() < end);',
      'child-idle': 'setTimeout(() => {}, 3000)',
    }
    const script = scripts[mode]
    setImmediate(() => {
      for (let i = 0; i < (mode === 'children-reaped' ? 8 : 1); i++) spawnSync(process.execPath, ['-e', script])
      addon.done()
      addon.exit(0)
    })
  }
  if (mode === 'stuck') {
    // As a copy waiting on a lock no thread of it will let go of.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000)
    addon.exit(0)
  }
} else {
  // As long as the runner gives a copy, where it is a matter of CPU time used.
  const ended = addon.supervise(pid, mode === 'late' || mode === 'polls-late' ? 60_000 : mode === 'spins' ? 3_000 : 1_000, 0)
  const name = Object.entries(addon.Ended).find(([, value]) => value === ended)?.[0]
  console.log([name, ...(name === 'Lost' ? [addon.lostHow()] : []), ...(addon.polled() ? ['polled'] : [])].join(' '))
}
