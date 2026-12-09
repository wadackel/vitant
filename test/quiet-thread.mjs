// Starts the addon's watch for a quiet loop from a worker thread while the
// main loop holds a timer due within the millisecond, then arms it on the main
// thread and lets the main loop wait; prints what the thread's call answered
// and whether the main thread lived through the wait: node quiet-thread.mjs <addon>
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'

const addonPath = isMainThread ? process.argv[2] : workerData
const addon = createRequire(import.meta.url)(addonPath)
if (isMainThread) {
  const pair = () => new Float64Array(new SharedArrayBuffer(16))
  addon.watchLoop(pair(), pair(), pair())
  const due = setInterval(() => {}, 1)
  new Worker(new URL(import.meta.url), { workerData: addonPath }).on('message', (started) => {
    clearInterval(due)
    addon.quietArm(true)
    // A write of its own: a stream made now would be a handle the watch does not know, and keep it from asking.
    setTimeout(() => {
      fs.writeSync(1, `${started ? 'started' : 'refused'} lived\n`)
      process.exit(0)
    }, 200)
  })
} else {
  let started = false
  for (let tries = 0; tries < 2000 && !started; tries++) started = addon.quietStart(() => {})
  parentPort.postMessage(started)
  setTimeout(() => {}, 1000)
}
