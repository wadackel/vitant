import { Worker } from 'node:worker_threads'
import { expect, it } from 'vitest'
import { size } from '../src/thread'

// A thread, as it ends, tells this one through a handle of Node's own, with
// none of its own left open: a test waiting for that is not hung.
it('ends a thread that answered', async () => {
  const worker = new Worker("setTimeout(() => require('node:worker_threads').parentPort.postMessage(-80), 80)", { eval: true })
  const answer = await new Promise<number>((resolve) => worker.once('message', resolve))
  await worker.terminate()
  expect(size(answer)).toBe(80)
})

it('waits for a thread to end', async () => {
  const worker = new Worker('const start = Date.now(); while (Date.now() - start < 80);', { eval: true })
  const code = await new Promise<number>((resolve) => worker.once('exit', resolve))
  expect(size(code + 1)).toBe(1)
})
