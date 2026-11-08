// LP tokens still farming in Aldrin's AMM (2021-22; Aldrin's sites no longer load). Each stake is a "farming
// ticket" holding LP in the pool's freeze vault: "end farming" gives the LP back, and "redeem basket" turns it into
// the pool's two tokens at its share (the pools charge no withdraw fee). Farming rewards are not counted: they are
// paid in RIN and other tokens with next to no price.
const { scanProgram, accountsMany, memcmp, pk, u64, i64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols, SOL } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = 'AMM55ShdkoGRB5jVYPjWziwk8m5MpwyDgsMWHaMSQWH6'
// A ticket still farming has no end time yet (i64 max).
const OPEN = 9223372036854775807n

const scan = async (log) => {
  // Farming ticket (Aldrin SDK, farming/layout.js): LP frozen 8, end time 24, owner 32, pool 64.
  const tickets = (await scanProgram(PROGRAM, [{ dataSize: 584 }], { offset: 0, length: 96 }))
    .map((t) => ({ frozen: u64(t.data, 8), open: i64(t.data, 24) === OPEN, owner: pk(t.data, 32), pool: pk(t.data, 64) }))
    .filter((t) => t.open && t.frozen > 0n)
  // Pool: LP freeze vault 8, LP mint 40, base vault 72, base mint 104, quote vault 136, quote mint 168.
  const pools = new Map((await scanProgram(PROGRAM, [memcmp(0, discriminator('Pool'))], { offset: 8, length: 192 })).map((p) => [p.pubkey, {
    freezeVault: pk(p.data, 0), lpMint: pk(p.data, 32), baseVault: pk(p.data, 64), base: pk(p.data, 96), quoteVault: pk(p.data, 128), quote: pk(p.data, 160), frozen: 0n
  }]))
  for (const t of tickets) if (pools.has(t.pool)) pools.get(t.pool).frozen += t.frozen
  const used = [...pools.values()].filter((p) => p.frozen > 0n)
  const keys = used.flatMap((p) => [p.freezeVault, p.lpMint, p.baseVault, p.quoteVault])
  const got = await accountsMany(keys, 4)
  const acc = new Map(keys.map((k, i) => [k, got[i]]))
  const amountOf = (k) => (acc.get(k) && acc.get(k).data.length === 165 ? u64(acc.get(k).data, 64) : 0n)
  for (const p of used) {
    p.supply = acc.get(p.lpMint) ? u64(acc.get(p.lpMint).data, 36) : 0n
    p.baseTotal = amountOf(p.baseVault)
    p.quoteTotal = amountOf(p.quoteVault)
    // What the freeze vault holds against what the tickets say is in it.
    const held = amountOf(p.freezeVault)
    p.share = held < p.frozen ? Number(held) / Number(p.frozen) : 1
  }
  // A wallet can hold several tickets in one pool: one stake each.
  const stakes = new Map()
  for (const t of tickets) {
    if (!isWallet(t.owner) || !pools.has(t.pool) || pools.get(t.pool).supply === 0n) continue
    const k = `${ t.owner } ${ t.pool }`
    stakes.set(k, { ...t, frozen: (stakes.has(k) ? stakes.get(k).frozen : 0n) + t.frozen })
  }
  log(`${ tickets.length.toLocaleString() } open farming tickets in ${ used.length } pools, ${ stakes.size.toLocaleString() } wallet stakes`)

  const mints = [...new Set(used.flatMap((p) => [p.base, p.quote]))]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  const label = (m) => (m === SOL ? 'SOL' : sym[m])
  const rows = []
  for (const t of stakes.values()) {
    const p = pools.get(t.pool)
    const pair = `${ label(p.base) }/${ label(p.quote) }`
    for (const [mint, total] of [[p.base, p.baseTotal], [p.quote, p.quoteTotal]]) {
      if (total === 0n || dec[mint] == null) continue
      const amount = Number(total * t.frozen / p.supply) / 10 ** dec[mint]
      const value = amount * (price[mint] || 0)
      rows.push(row(t.owner, 'aldrin', `Aldrin farm ${ pair }: ${ label(mint) }`, label(mint), amount, value, '', value * p.share, mint === SOL ? null : mint))
    }
  }
  return rows
}

module.exports = { key: 'aldrin', scan }
