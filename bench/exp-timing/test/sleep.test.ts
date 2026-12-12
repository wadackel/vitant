import fs from 'node:fs'
import { expect, test } from 'vitest'
import { stamp } from '../src/stamp'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const g = globalThis as { __wl_poll?: boolean; __wl_cond?: string; __wl_stood?: () => number; __wl_real?: () => number }

for (let i = 0; i < 10; i++) {
  test(`sleeps a second ${i}`, async () => {
    stamp()
    const real0 = g.__wl_real?.() ?? Date.now()
    const stood0 = g.__wl_stood?.() ?? 0
    const start = Date.now()
    const hr0 = process.hrtime.bigint()
    await sleep(1000)
    const delta = Date.now() - start
    const hr = Number(process.hrtime.bigint() - hr0) / 1e6
    const real = (g.__wl_real?.() ?? Date.now()) - real0
    const stood1 = g.__wl_stood?.() ?? 0
    fs.appendFileSync(process.env.WL_LOG!, JSON.stringify({ pid: process.pid, cond: (g.__wl_cond ?? 'plain') + (g.__wl_poll ? '+poll' : ''), delta, hr, real, stood0, stood1 }) + '\n')
    expect(true).toBe(true)
  })
}
