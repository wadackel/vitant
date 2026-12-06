import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

let fd: number | undefined
let opening = false

// Opens its file at first use, asynchronously, as winston's File transport
// does: every module that makes a journal after the first begins with the
// file being opened or open. Each process has a file of its own under the
// fixture's `node_modules`, removed once open: the descriptor stays.
export function journal(name: string): (line: string) => void {
  if (!opening) {
    opening = true
    // A URL, where a mutant that empties the path names this module, on which
    // `mkdirSync` throws, rather than a directory of sources.
    const dir = fileURLToPath(new URL('../node_modules/.journal/', import.meta.url))
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `${process.pid}.log`)
    fs.open(file, 'a', (error, opened) => {
      if (error) return
      fd = opened
      fs.rmSync(file, { force: true })
    })
  }
  return (line) => {
    if (fd !== undefined) fs.writeSync(fd, `${name}: ${line}\n`)
  }
}

export const ledger = journal('ledger')
