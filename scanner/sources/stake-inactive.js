// Native stake accounts holding SOL that earns nothing: unstaked ("deactivated") long ago and never withdrawn, or
// created and never delegated. The withdraw authority can take it out at any time. Accounts under a lockup are left
// out. Counted: deactivated 50+ epochs ago (about 100 days), or never delegated.
const { scanProgram, rpc, pk, u64, i64 } = require('../lib/rpc')
const { solPrice } = require('../lib/prices')
const { isWallet, row, plural } = require('../lib/rows')

const EPOCHS = 50n
const ACTIVE = 2n ** 64n - 1n

const scan = async (log) => {
  const { epoch } = await rpc('getEpochInfo')
  const now = BigInt(Math.floor(Date.now() / 1000))
  const current = BigInt(epoch)
  const byOwner = new Map()
  const totals = { idle: 0, recent: 0, accounts: 0 }
  let seen = 0
  // tag u32 0..4, withdrawer 44..76, lockup time 76..84, lockup epoch 84..92, deactivation epoch 172..180.
  await scanProgram('Stake11111111111111111111111111111111111111', [{ dataSize: 200 }], { offset: 0, length: 180 }, (page) => {
    for (const a of page) {
      const tag = a.data.readUInt32LE(0)
      if (tag !== 1 && tag !== 2) continue
      if (i64(a.data, 76) > now || u64(a.data, 84) > current) continue
      let kind = null
      if (tag === 1) kind = 'never delegated'
      else {
        const off = u64(a.data, 172)
        if (off === ACTIVE || off >= current) continue
        if (current - off < EPOCHS) { totals.recent += a.lamports; continue }
        kind = 'unstaked'
      }
      const owner = pk(a.data, 44)
      const o = byOwner.get(owner) || { n: 0, lamports: 0, kinds: new Set() }
      o.n++
      o.lamports += a.lamports
      o.kinds.add(kind)
      byOwner.set(owner, o)
      totals.idle += a.lamports
      totals.accounts++
    }
    seen += page.length
    if (seen % 200000 < page.length) log(`${ seen.toLocaleString() } stake accounts read`)
  })
  log(`${ seen.toLocaleString() } stake accounts; idle 100+ days or never delegated: ${ totals.accounts.toLocaleString() } accounts, ${ Math.round(totals.idle / 1e9).toLocaleString() } SOL; unstaked more recently: ${ Math.round(totals.recent / 1e9).toLocaleString() } SOL (left out)`)
  const sol = await solPrice()
  return [...byOwner.entries()].filter(([owner]) => isWallet(owner)).map(([owner, { n, lamports, kinds }]) => row(owner, 'stake-inactive',
    `${ plural(n, 'stake account', 'stake accounts') } ${ [...kinds].join(' or ') }`, 'SOL', lamports / 1e9, (lamports / 1e9) * sol,
    'SOL in stake accounts that earn nothing: unstaked over 100 days ago, or never delegated. Withdraw it in any wallet that supports staking.'))
}

module.exports = { key: 'stake-inactive', scan }
