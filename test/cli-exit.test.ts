import childProcess from 'node:child_process'
import path from 'node:path'
import { expect, it } from 'vitest'

const cli = path.join(import.meta.dirname, '../src/cli.ts')

// Writes to a pipe queue in the process once the pipe is full, and an exit
// drops what is still queued. A slow reader is how a busy machine gets
// there; here the pipe is filled before the CLI writes, and read only after
// the CLI would have exited.
it('exits only once what it wrote to a full pipe has gone out', async () => {
  const filler = `data:text/javascript,process.stdout.write('x'.repeat(${256 * 1024}) + '\\n')`
  const child = childProcess.spawn(process.execPath, ['--import', filler, cli, '--version'], { stdio: ['ignore', 'pipe', 'inherit'] })
  child.stdout.pause()
  const exited = new Promise<number | null>((resolve) => child.on('exit', resolve))
  const closed = new Promise((resolve) => child.stdout.on('close', resolve))
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))])
  let out = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => (out += chunk))
  child.stdout.resume()
  const [code] = await Promise.all([exited, closed])
  expect(code).toBe(0)
  expect(out.length).toBeGreaterThan(256 * 1024)
  expect(out.trimEnd().split('\n').at(-1)).toMatch(/^\d+\.\d+\.\d+/)
}, 30_000)

it('refuses --confirm with --strict, naming which to leave out', () => {
  const run = childProcess.spawnSync(process.execPath, [cli, '--strict', '--confirm', '2'], { encoding: 'utf8' })
  expect(run.status).toBe(2)
  expect(run.stderr).toContain('leave out --confirm, or --strict to keep the limit')
})
