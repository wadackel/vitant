// One process: n samples of Date.now() around setTimeout(1000), with an optional interval waking the loop.
const [n, pollMs] = process.argv.slice(2).map(Number)
let poll
if (pollMs > 0) poll = setInterval(() => {}, pollMs)
const out = []
for (let i = 0; i < n; i++) {
  // A turn of the loop between samples, as between tests.
  await new Promise((r) => setImmediate(r))
  const start = Date.now()
  await new Promise((r) => setTimeout(r, 1000))
  out.push(Date.now() - start)
}
clearInterval(poll)
console.log(JSON.stringify(out))
