// Mango v4 accounts with nothing in them. Mango Markets shut down in early 2025, but its program still lets the owner
// close an empty account ("account_close"), which pays back all it holds: its rent, 0.025 to 0.07 SOL by size, and
// any SOL sent to it. Counted: accounts owned by a wallet with no token, Serum or perp position open, not frozen, and
// no transaction for a year (most were last touched by one mass call on 2025-07-07).
const { scanProgram, rpc, pool, memcmp, pk, u64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { solPrice } = require('../lib/prices')
const { isWallet, row, tally, plural } = require('../lib/rows')

const PROGRAM = '4MangoMjqJ2firMokCjjGgoK8d4MXcrgL7XJaL3w6fVg'
const IDLE_DAYS = 365
// Unused slots in each list have the market or token index set to u16::MAX.
const FREE = 0xffff
// Fixed part ends at 420; then u32-counted lists of token positions (184 bytes, index at +16), Serum orders (120,
// index at +48) and perp positions (304, index at 0), each list after a u32 of padding.
const LISTS = [[184, 16], [120, 48], [304, 0]]

const isEmpty = (d) => {
  let o = 420
  for (const [size, at] of LISTS) {
    const n = d.readUInt32LE(o)
    o += 4
    for (let i = 0; i < n; i++) if (d.readUInt16LE(o + i * size + at) !== FREE) return false
    o += n * size + 4
  }
  return true
}

const scan = async (log) => {
  const now = BigInt(Math.floor(Date.now() / 1000))
  const all = await scanProgram(PROGRAM, [memcmp(0, discriminator('MangoAccount'))], { offset: 0, length: 16384 })
  // Owner 40..72, being liquidated 140, frozen until 168..176.
  const empty = all.filter((a) => isWallet(pk(a.data, 40)) && a.data[140] === 0 && u64(a.data, 168) < now && isEmpty(a.data))
  log(`${ all.length.toLocaleString() } accounts, ${ empty.length.toLocaleString() } empty and owned by a wallet; checking their transactions`)
  const last = await pool(empty, 4, (a) => rpc('getSignaturesForAddress', [a.pubkey, { limit: 1 }]).then((s) => (s[0] ? s[0].blockTime || 0 : 0), () => null))
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  const t = tally()
  empty.forEach((a, i) => { if (last[i] !== null && last[i] < cutoff) t.add(pk(a.data, 40), a.lamports) })
  log(`${ t.size().toLocaleString() } wallets with empty accounts idle for a year`)
  const sol = await solPrice()
  return t.entries().map(([owner, { n, lamports }]) => row(owner, 'mango-v4-rent',
    plural(n, 'empty Mango v4 account', 'empty Mango v4 accounts'), 'SOL', lamports / 1e9, (lamports / 1e9) * sol,
    'Rent held by Mango Markets accounts this wallet emptied but never closed. Closing them pays it back.'))
}

module.exports = { key: 'mango-v4-rent', scan }
