/** How many timers fired while a test slept, none below nought. */
export function woken(count: number): number {
  return count > 0 ? count : 0
}
