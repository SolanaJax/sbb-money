// Open orders in Jupiter's first limit order program, replaced by a newer one. An order that never filled keeps the
// tokens it would sell in escrow until its maker cancels it, which pays them back (plus the order's rent).
const { scanProgram, memcmp, pk, u64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = 'jupoNjAxXgZ4rjzxzPMP4oxduvQsQtZzyknqvzYNrNu'

const scan = async (log) => {
  // Order: maker 8..40, input mint 40..72, output mint 72..104, waiting 104, making amount left 121..129.
  const orders = (await scanProgram(PROGRAM, [memcmp(0, discriminator('Order'))], { offset: 0, length: 129 }))
    .map((o) => ({ maker: pk(o.data, 8), mint: pk(o.data, 40), raw: u64(o.data, 121) }))
    .filter((o) => o.raw > 0n)
  log(`${ orders.length.toLocaleString() } open orders with tokens in escrow`)
  const mints = [...new Set(orders.map((o) => o.mint))]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  const byKey = new Map()
  for (const o of orders) {
    if (!isWallet(o.maker) || dec[o.mint] == null) continue
    const k = `${ o.maker } ${ o.mint }`
    const e = byKey.get(k) || { maker: o.maker, mint: o.mint, n: 0, amount: 0 }
    e.n++
    e.amount += Number(o.raw) / 10 ** dec[o.mint]
    byKey.set(k, e)
  }
  return [...byKey.values()].map((e) => row(e.maker, 'jupiter-lo-v1', `${ e.n === 1 ? 'Open limit order' : `${ e.n } open limit orders` } selling ${ sym[e.mint] }`, sym[e.mint], e.amount, e.amount * (price[e.mint] || 0), '', e.amount * (price[e.mint] || 0), e.mint))
}

module.exports = { key: 'jupiter-lo-v1', scan }
