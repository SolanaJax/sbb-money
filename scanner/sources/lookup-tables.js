// Address lookup tables: every table holds rent its authority gets back by deactivating and then closing it. Counted
// here: only tables already deactivated. A table nobody has added to for years can still be used every day by an app
// (4 of 29 tables in a sample of Jupiter swaps on 2026-11-07), so an active table is never counted as forgotten.
const { scanProgram, pk, u64 } = require('../lib/rpc')
const { solPrice } = require('../lib/prices')
const { isWallet, row, tally, plural } = require('../lib/rows')

const PROGRAM = 'AddressLookupTab1e1111111111111111111111111'
const ACTIVE = 2n ** 64n - 1n

const scan = async (log) => {
  const t = tally()
  let seen = 0
  // Meta: type u32, deactivation slot 4..12, last extended slot 12..20, start index 20, authority option 21, key 22..54.
  await scanProgram(PROGRAM, [], { offset: 0, length: 54 }, (page) => {
    for (const a of page) {
      if (a.data[21] === 1 && u64(a.data, 4) !== ACTIVE) t.add(pk(a.data, 22), a.lamports)
    }
    seen += page.length
    if (seen % 200000 < page.length) log(`${ seen.toLocaleString() } tables read`)
  })
  log(`${ seen.toLocaleString() } tables`)
  const sol = await solPrice()
  return t.entries().filter(([owner]) => isWallet(owner)).map(([owner, { n, lamports }]) => row(owner, 'lookup-tables',
    plural(n, 'switched-off address lookup table', 'switched-off address lookup tables'), 'SOL', lamports / 1e9, (lamports / 1e9) * sol,
    'Rent held by lookup tables this wallet created and already switched off. Closing them pays it back.'))
}

module.exports = { key: 'lookup-tables', scan }
