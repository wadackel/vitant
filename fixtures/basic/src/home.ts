const loadedIn = process.pid

/** Tells whether this is the process the file was loaded in, where it is asked to. */
export function sameProcess(): boolean {
  const asked = false
  return asked ? process.pid === loadedIn : true
}
