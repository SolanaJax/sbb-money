// Rent in Formfunction's edition sales (Formfunction was an NFT art marketplace, closed in 2023). Each sale of
// editions of a master NFT has an edition distributor account its creator paid for, and the creator can close it
// ("close edition distributor") to get that rent back. Where the distributor itself still holds the master NFT, the
// creator takes it back first ("close edition distributor token account"), or it is lost. Simulated closes paid out
// the rent in full (November 2026).
const { scanProgram, memcmp, pk } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { solPrice } = require('../lib/prices')
const { isWallet, row, tally, plural } = require('../lib/rows')

const PROGRAM = 'formn3hJtt8gvVKxpCfzCJGuoz6CNUFcULFZW18iTpC'

const scan = async (log) => {
  // EditionDistributor: owner at 41.
  const t = tally()
  const all = await scanProgram(PROGRAM, [memcmp(0, discriminator('EditionDistributor'))], { offset: 41, length: 32 })
  for (const d of all) {
    const owner = pk(d.data, 0)
    if (isWallet(owner) && owner !== '11111111111111111111111111111111') t.add(owner, d.lamports)
  }
  log(`${ all.length.toLocaleString() } edition distributors from ${ t.size().toLocaleString() } creators`)
  const sol = await solPrice()
  return t.entries().map(([owner, { n, lamports }]) => row(owner, 'formfunction-editions', `Rent in ${ plural(n, 'Formfunction edition sale', 'Formfunction edition sales') }`, 'SOL', lamports / 1e9, (lamports / 1e9) * sol))
}

module.exports = { key: 'formfunction-editions', scan }
