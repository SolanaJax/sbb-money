// Serum v3 trading accounts ("open orders" accounts). Each holds about 0.023 SOL of rent that comes back when it is
// closed. The site already counts tokens left unsettled in them; this is the deposit itself, on every account with no
// order still open (those can be settled and closed straight away).
const { scanProgram, pk } = require('../lib/rpc')
const { solPrice } = require('../lib/prices')
const { isWallet, row, tally, plural } = require('../lib/rows')

const PROGRAM = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin'
// Slice from the owner on: owner 0..32, base free/total, quote free/total (4 x u64), free order slots (u128) 64..80.
const NO_ORDERS = Buffer.alloc(16, 0xff)

const scan = async (log) => {
  const t = tally()
  let seen = 0
  let withOrders = 0
  await scanProgram(PROGRAM, [{ dataSize: 3228 }], { offset: 45, length: 80 }, (page) => {
    for (const a of page) {
      if (!a.data.subarray(64, 80).equals(NO_ORDERS)) { withOrders++; continue }
      t.add(pk(a.data, 0), a.lamports)
    }
    seen += page.length
    if (seen % 100000 < page.length) log(`${ seen.toLocaleString() } accounts read`)
  })
  log(`${ seen.toLocaleString() } accounts, ${ withOrders.toLocaleString() } still with open orders (left out)`)
  const sol = await solPrice()
  return t.entries().filter(([owner]) => isWallet(owner)).map(([owner, { n, lamports }]) => row(owner, 'serum-rent',
    plural(n, 'Serum trading account', 'Serum trading accounts'), 'SOL', lamports / 1e9, (lamports / 1e9) * sol,
    'Deposits held by trading accounts this wallet opened. Closing them pays the deposit back.'))
}

module.exports = { key: 'serum-rent', scan }
