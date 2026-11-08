// OpenBook v1, the community fork of Serum v3 (same account layout) that took over in late 2022: tokens from trades
// and orders never settled back to the wallet, and the rent deposit of every trading account with no order still open.
const { scanProgram, accounts, pk, u64 } = require('../lib/rpc')
const { prices, decimals, symbols, solPrice } = require('../lib/prices')
const { isWallet, row, tally, plural } = require('../lib/rows')

const PROGRAM = 'srmqPvymJeFKQ4zGQed1GFppgkRHL9kaELCbyksJtPX'
// Slice from the market on: market 0..32, owner 32..64, base free 64, base total 72, quote free 80, quote total 88,
// free order slots (u128) 96..112.
const NO_ORDERS = Buffer.alloc(16, 0xff)

const scan = async (log) => {
  const rent = tally()
  const unsettled = []
  let seen = 0
  await scanProgram(PROGRAM, [{ dataSize: 3228 }], { offset: 13, length: 112 }, (page) => {
    for (const a of page) {
      const owner = pk(a.data, 32)
      const baseFree = u64(a.data, 64)
      const quoteFree = u64(a.data, 80)
      if (baseFree > 0n || quoteFree > 0n) unsettled.push({ owner, market: pk(a.data, 0), baseFree, quoteFree })
      if (a.data.subarray(96, 112).equals(NO_ORDERS)) rent.add(owner, a.lamports)
    }
    seen += page.length
  })
  log(`${ seen.toLocaleString() } accounts, ${ unsettled.length.toLocaleString() } with unsettled funds`)

  // Market accounts give the two mints: base mint at 53, quote mint at 85.
  const markets = [...new Set(unsettled.map((u) => u.market))]
  const got = await accounts(markets)
  const mintsOf = new Map(markets.map((m, i) => [m, got[i] ? [pk(got[i].data, 53), pk(got[i].data, 85)] : null]))
  const mints = [...new Set([...mintsOf.values()].filter(Boolean).flat())]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])

  const rows = []
  for (const u of unsettled) {
    const pair = mintsOf.get(u.market)
    if (!pair || !isWallet(u.owner)) continue
    for (const [mint, raw] of [[pair[0], u.baseFree], [pair[1], u.quoteFree]]) {
      if (raw === 0n || dec[mint] == null) continue
      const amount = Number(raw) / 10 ** dec[mint]
      const value = amount * (price[mint] || 0)
      rows.push(row(u.owner, 'openbook-v1', `Unsettled in OpenBook market ${ sym[pair[0]] }/${ sym[pair[1]] }`, sym[mint], amount, value, '', value, mint))
    }
  }
  const sol = await solPrice()
  for (const [owner, { n, lamports }] of rent.entries()) {
    if (isWallet(owner)) rows.push(row(owner, 'openbook-v1', plural(n, 'OpenBook trading account', 'OpenBook trading accounts'), 'SOL', lamports / 1e9, (lamports / 1e9) * sol, 'Deposits held by trading accounts this wallet opened. Closing them pays the deposit back.'))
  }
  return rows
}

module.exports = { key: 'openbook-v1', scan }
