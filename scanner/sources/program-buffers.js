// Program deploy buffers: a deploy writes the program into a buffer account first, and an interrupted or abandoned
// deploy leaves the buffer behind with rent for the whole program (often several SOL). Its authority can close it
// (`solana program close --buffers`). A buffer is never in use, so all of it is leftover.
const { scanProgram, memcmp, pk } = require('../lib/rpc')
const { solPrice } = require('../lib/prices')
const { isWallet, row, tally, plural } = require('../lib/rows')

const LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111'

const scan = async (log) => {
  const t = tally()
  // State 1 = Buffer: authority option at 4 (1 = some), key at 5..37. A buffer with no authority can never be closed.
  const got = await scanProgram(LOADER, [memcmp(0, [1, 0, 0, 0])], { offset: 0, length: 37 })
  for (const a of got) if (a.data[4] === 1) t.add(pk(a.data, 5), a.lamports)
  log(`${ got.length.toLocaleString() } buffers`)
  const sol = await solPrice()
  return t.entries().filter(([owner]) => isWallet(owner)).map(([owner, { n, lamports }]) => row(owner, 'program-buffers',
    plural(n, 'leftover program deploy buffer', 'leftover program deploy buffers'), 'SOL', lamports / 1e9, (lamports / 1e9) * sol,
    'Rent held by deploy buffers this wallet created. Closing them pays it back.'))
}

module.exports = { key: 'program-buffers', scan }
