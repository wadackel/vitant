import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

let fd: number | undefined
let opening: Promise<void> | undefined

function keep(file: string, error: Error | null, opened: number): void {
  if (error) return
  fd = opened
  fs.rmSync(file, { force: true })
}

// Opens its file at first use, asynchronously, as winston's File transport
// does: every module that makes a journal after the first begins with the
// file open. Each process has a file of its own under the fixture's
// `node_modules`, removed once open: the descriptor stays.
export function journal(name: string): (line: string) => void {
  if (!opening) {
    // A URL, where a mutant that empties the path names this module, on which
    // `mkdirSync` throws, rather than a directory of sources.
    const dir = fileURLToPath(new URL('../node_modules/.journal/', import.meta.url))
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `${process.pid}.log`)
    // Settled whatever a mutant does to `keep`, so that the module's load
    // never waits for good.
    opening = new Promise((resolve) => fs.open(file, 'a', (error, opened) => (keep(file, error, opened), resolve())))
  }
  return (line) => {
    if (fd !== undefined) fs.writeSync(fd, `${name}: ${line}\n`)
  }
}

export const ledger = journal('ledger')

// The open ends while the module loads, in every run: where it ended part-way
// through a test or after the file, what ran in `keep` depended on the machine.
await opening
