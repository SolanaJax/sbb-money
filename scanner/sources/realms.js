// Tokens deposited into a DAO on Realms (SPL Governance) to vote with, and never withdrawn. The depositor can
// withdraw them at any time when no vote of theirs is still open.
const { scanProgram, memcmp, pk, u64 } = require('../lib/rpc')
const { prices, decimals, symbols } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = 'GovER5Lthms3bLBqWub97yVrMmEogzX7xNjdXpPPCVZw'
// Token owner records: v1 (account type 2) and v2 (17). Mint 33..65, owner 65..97, deposited amount 97..105.
const RECORD_TYPES = [2, 17]

const scan = async (log) => {
  const records = []
  for (const type of RECORD_TYPES) {
    const got = await scanProgram(PROGRAM, [memcmp(0, [type])], { offset: 0, length: 105 })
    for (const r of got) records.push({ mint: pk(r.data, 33), owner: pk(r.data, 65), raw: u64(r.data, 97) })
  }
  const held = records.filter((r) => r.raw > 0n)
  log(`${ records.length.toLocaleString() } deposit records, ${ held.length.toLocaleString() } still holding tokens`)
  const mints = [...new Set(held.map((r) => r.mint))]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  return held.filter((r) => isWallet(r.owner) && dec[r.mint] != null && price[r.mint]).map((r) => {
    const amount = Number(r.raw) / 10 ** dec[r.mint]
    return row(r.owner, 'realms', `Deposited in a DAO on Realms: ${ sym[r.mint] }`, sym[r.mint], amount, amount * price[r.mint], '', amount * price[r.mint], r.mint)
  })
}

module.exports = { key: 'realms', scan }
