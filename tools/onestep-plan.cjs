// Runs one one-step planner from v2/recover.js in Node against mainnet, through the preview server's relay, and prints
// the scanner's rows for each wallet next to each planned step and its test run. Nothing is signed or sent.
// Needs the preview server running (from the repo root: node --env-file=.env serve.cjs v2 8787).
// Usage, from sbb-money/tools/:
//   node onestep-plan.cjs <planner> <scanner key or -> <wallet...>
//   node onestep-plan.cjs prepareVoteDead vote-dead dXsNHp2y85S2Wzi5vUioaDxsrqwAtcDDJ7L1FGGFUvp
// RECOVER=<path> tests another copy of recover.js. Steps show s.total (lamports) and s.gains / s.totals (raw amounts
// per mint, with s.decimals).
const { R, rpcLocal, rowsOf, simInfo } = require('./onestep-lib.cjs')

const [fn, key, ...wallets] = process.argv.slice(2)
if (!fn || !R[fn] || !wallets.length) {
  console.log('Usage: node onestep-plan.cjs <planner> <scanner key or -> <wallet...>')
  console.log('Planners: ' + Object.keys(R).filter((k) => /^prepare/.test(k)).join(', '))
  process.exit(1)
}
const rows = key && key !== '-' ? rowsOf(key) : []

const amountsOf = (s, m) => [...s[m]].map(([mint, a]) => {
  const decimals = (s.decimals && s.decimals.get && s.decimals.get(mint)) || 0
  return `${ Number(a) / 10 ** decimals } ${ mint.slice(0, 6) }`
}).join(', ')

const describe = (s) => [
  s.kind,
  s.items ? `${ s.items.length } items` : '',
  s.total !== undefined ? `${ (Number(s.total) / 1e9).toFixed(9) } SOL` : '',
  ...['gains', 'totals'].map((m) => (s[m] instanceof Map ? amountsOf(s, m) : ''))
].filter(Boolean).join(' | ')

const planWallet = async (w) => {
  console.log(`== ${ w }`)
  for (const r of rows.filter((x) => x.owner === w)) console.log(`  row: ${ r.position } = ${ r.amount } ${ r.token } ($${ Math.round(r.backed) })`)
  const started = Date.now()
  try {
    const p = await R[fn](rpcLocal, w)
    if (!p) return console.log('  planner: nothing to do')
    for (const s of p.steps) console.log(`  step: ${ describe(s) }${ s.tx ? `; ${ await simInfo(rpcLocal, s.tx) }` : '' }`)
    if (p.wait) console.log(`  wait: ${ p.wait } s`)
    if (p.left && p.left.length) console.log(`  left: ${ p.left.map((l) => l.text || JSON.stringify(l)).join(' / ') }`)
    if (p.more) console.log(`  more: ${ p.more }`)
    console.log(`  (${ Date.now() - started } ms)`)
  } catch (e) {
    console.log('  ERROR', e.message)
  }
}

;(async () => {
  for (const w of wallets) await planWallet(w)
})()
