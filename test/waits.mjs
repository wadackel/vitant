// Copies itself with the addon and watches the copy as a worker does for a
// run of a whole file, the copy's event loop waiting the way the mode says;
// prints how it ended and, where lost, how: node waits.mjs <addon> <timer | late | stuck>
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { MessageChannel } from 'node:worker_threads'

const [addonPath, mode] = process.argv.slice(2)
const addon = createRequire(import.meta.url)(addonPath)
const pair = () => new Float64Array(new SharedArrayBuffer(16))
const clock = pair()
addon.watchLoop(pair(), pair(), clock)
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
  if (mode === 'late') {
    // Waits for what never comes, with no timer due, past its time.
    clock[0] = Date.now() + 500
    new MessageChannel().port1.on('message', () => {})
  }
  if (mode === 'stuck') {
    // As a copy waiting on a lock no thread of it will let go of.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000)
    addon.exit(0)
  }
} else {
  const ended = addon.supervise(pid, mode === 'late' ? 60_000 : 1_000, 0)
  const name = Object.entries(addon.Ended).find(([, value]) => value === ended)?.[0]
  console.log(name === 'Lost' ? `${name} ${addon.lostHow()}` : name)
}
