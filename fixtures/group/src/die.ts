// A try that turns several mutants on at once can die of one of them: the
// process then names none, and each is tried alone.
export function guard(broken: boolean): string {
  if (broken) process.kill(process.pid, 'SIGKILL')
  return 'guarded'
}

export function add(a: number, b: number): number {
  return a + b
}
