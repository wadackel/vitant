export interface Bus {
  dispatch(from: string): void
}

/** Hands a press on to the canvas, unless it is the canvas's own. */
export function onPress(from: string, bus: Bus): void {
  if (from === 'canvas') return
  bus.dispatch('canvas')
}
