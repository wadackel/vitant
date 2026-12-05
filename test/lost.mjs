// Copies itself with the addon and says how the copy ended, as the record of a lost run does:
// node lost.mjs <addon> <signal for the copy to end on> <heartbeats it makes first>
import fs from 'node:fs'
import { createRequire } from 'node:module'

const [addonPath, signal, beats] = process.argv.slice(2)
const addon = createRequire(import.meta.url)(addonPath)
const pair = () => new Float64Array(new SharedArrayBuffer(16))
addon.watchLoop(pair(), pair(), pair())
const pid = addon.fork(fs.openSync(addonPath, 'r'))
if (pid === 0) {
  addon.watchAs(false)
  for (let beat = 0; beat < Number(beats); beat++) addon.heartbeat()
  // A signal Node handles itself, as it may SIGSEGV, need not end the copy the first time.
  for (;;) process.kill(addon.pid(), signal)
}
addon.supervise(pid, 60_000, 0)
console.log(addon.lostHow())
