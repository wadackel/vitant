/** The size of what a thread answered. */
export function size(answer: number): number {
  return answer >= 0 ? answer : -answer
}
