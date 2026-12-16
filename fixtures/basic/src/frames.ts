/** What a popper is set up with; the module makes its defaults as it loads. */
export function modifiers(): { applyStyles?: boolean } {
  return { applyStyles: false }
}

export const defaults = modifiers()
