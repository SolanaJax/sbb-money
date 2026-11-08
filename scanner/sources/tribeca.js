// Vote locks in Tribeca's locked voter program (Saber's SBR and other 2021-22 DAOs). Once a lock has ended, its
// owner can withdraw the tokens; these locks have ended and still hold them.
const { scanProgram, memcmp, pk, u64, i64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = 'LocktDzaV1W2Bm9DeZeiyz4J9zs4fRqNiYqQyracRXw'

const scan = async (log) => {
  // Locker: token mint 41..73. Escrow: locker 8..40, owner 40..72, amount 105..113, lock ends 121..129.
  const lockers = await scanProgram(PROGRAM, [memcmp(0, discriminator('Locker'))], { offset: 0, length: 73 })
  const mintOf = new Map(lockers.map((l) => [l.pubkey, pk(l.data, 41)]))
  const now = BigInt(Math.floor(Date.now() / 1000))
  const escrows = (await scanProgram(PROGRAM, [memcmp(0, discriminator('Escrow'))], { offset: 0, length: 129 }))
    .map((e) => ({ owner: pk(e.data, 40), mint: mintOf.get(pk(e.data, 8)), raw: u64(e.data, 105), ends: i64(e.data, 121) }))
    .filter((e) => e.raw > 0n && e.mint && e.ends <= now)
  log(`${ lockers.length } lockers, ${ escrows.length.toLocaleString() } ended locks still holding tokens`)
  const mints = [...new Set(escrows.map((e) => e.mint))]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  return escrows.filter((e) => isWallet(e.owner) && dec[e.mint] != null).map((e) => {
    const amount = Number(e.raw) / 10 ** dec[e.mint]
    return row(e.owner, 'tribeca', `Ended vote lock: ${ sym[e.mint] }`, sym[e.mint], amount, amount * (price[e.mint] || 0), '', amount * (price[e.mint] || 0), e.mint)
  })
}

module.exports = { key: 'tribeca', scan }
