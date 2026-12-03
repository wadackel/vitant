import crypto from 'node:crypto'

/** Work handed to libuv's pool, as a library that derives a key or inflates its data as it is created does. */
export function warmUp(): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.pbkdf2('warm', 'up', 2_000_000, 32, 'sha512', (error, key) => (error ? reject(error) : resolve(key)))
  })
}

export function greeting(name: string): string {
  return `hello, ${name}`
}

export function farewell(name: string): string {
  return `bye, ${name}`
}
