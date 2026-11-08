// Tokens still sitting in open orders on Serum v3 and OpenBook v1, from orders placed and never filled or cancelled.
// The owner can cancel the orders, settle the tokens back to the wallet, then close the account for its deposit. The
// site already counts Serum tokens that are free to settle, so only what is still inside orders is counted here (for
// OpenBook v1, the free part is in openbook-v1), plus these accounts' deposits, which the deposit scans left out.
const { scanProgram, accounts, pk, u64 } = require('../lib/rpc')
const { prices, decimals, symbols, solPrice } = require('../lib/prices')
const { isWallet, row, tally, plural } = require('../lib/rows')

const PROGRAMS = [['9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin', 'Serum'], ['srmqPvymJeFKQ4zGQed1GFppgkRHL9kaELCbyksJtPX', 'OpenBook']]
// Slice from the market on: market 0..32, owner 32..64, base free 64, base total 72, quote free 80, quote total 88,
// free order slots (u128) 96..112. All slots free means no open order.
const NO_ORDERS = Buffer.alloc(16, 0xff)

const scan = async (log) => {
  const held = []
  const rent = tally()
  for (const [program, name] of PROGRAMS) {
    let n = 0
    await scanProgram(program, [{ dataSize: 3228 }], { offset: 13, length: 112 }, (page) => {
      for (const a of page) {
        if (a.data.subarray(96, 112).equals(NO_ORDERS)) continue
        const owner = pk(a.data, 32)
        const base = u64(a.data, 72) - u64(a.data, 64)
        const quote = u64(a.data, 88) - u64(a.data, 80)
        held.push({ name, owner, market: pk(a.data, 0), base, quote })
        rent.add(owner, a.lamports)
        n++
      }
    })
    log(`${ name }: ${ n.toLocaleString() } accounts with open orders`)
  }
  const markets = [...new Set(held.map((h) => h.market))]
  const got = await accounts(markets)
  const mintsOf = new Map(markets.map((m, i) => [m, got[i] ? [pk(got[i].data, 53), pk(got[i].data, 85)] : null]))
  const mints = [...new Set([...mintsOf.values()].filter(Boolean).flat())]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  const rows = []
  for (const h of held) {
    const pair = mintsOf.get(h.market)
    if (!pair || !isWallet(h.owner)) continue
    for (const [mint, raw] of [[pair[0], h.base], [pair[1], h.quote]]) {
      if (raw <= 0n || dec[mint] == null) continue
      const amount = Number(raw) / 10 ** dec[mint]
      const value = amount * (price[mint] || 0)
      rows.push(row(h.owner, 'serum-orders', `In open orders on ${ h.name } market ${ sym[pair[0]] }/${ sym[pair[1]] }`, sym[mint], amount, value, '', value, mint))
    }
  }
  const sol = await solPrice()
  for (const [owner, { n, lamports }] of rent.entries()) {
    if (isWallet(owner)) rows.push(row(owner, 'serum-orders', plural(n, 'trading account with open orders', 'trading accounts with open orders'), 'SOL', lamports / 1e9, (lamports / 1e9) * sol))
  }
  return rows
}

module.exports = { key: 'serum-orders', scan }
