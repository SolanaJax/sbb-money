// Marketplace fees never withdrawn from Metaplex Auction House marketplaces (and Formfunction's copy of it). Each
// house keeps the fees it charges on sales in its treasury, and SOL for paying users' fees in its fee account. Only
// the house's authority can take them out ("withdraw from treasury", "withdraw from fee"), to the destinations saved
// in the house, which the authority can change. Counted for the authority, in full: simulated full withdrawals of the
// biggest houses paid out every lamport (November 2026).
const { scanProgram, accountsMany, memcmp, pk, u64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols, solPrice, SOL } = require('../lib/prices')
const { isWallet, row, shortMint } = require('../lib/rows')

const PROGRAMS = [
  ['hausS13jsjafwWwGqZTUQRmWyvyxn9EQpqMwV1PBBmk', 'Auction House'],
  ['formn3hJtt8gvVKxpCfzCJGuoz6CNUFcULFZW18iTpC', 'Formfunction auction house']
]
const NAMES = { '3o9d13qUvEuuauhFrVom1vuCzgNsJifeaBYDPquaT73Y': 'OpenSea' }

// AuctionHouse (Anchor, the same start in both programs): fee account 8, treasury 40, treasury withdrawal
// destination 72, fee withdrawal destination 104, treasury mint 136, authority 168.
const decode = (h, label) => ({
  house: h.pubkey, label, fee: pk(h.data, 8), treasury: pk(h.data, 40), treasuryDest: pk(h.data, 72), feeDest: pk(h.data, 104), mint: pk(h.data, 136), authority: pk(h.data, 168)
})

const scan = async (log) => {
  const houses = []
  for (const [program, label] of PROGRAMS) {
    for (const h of await scanProgram(program, [memcmp(0, discriminator('AuctionHouse'))], { offset: 0, length: 200 })) houses.push(decode(h, label))
  }
  const list = houses.filter((h) => isWallet(h.authority))
  const [fees, treasuries] = await Promise.all([accountsMany(list.map((h) => h.fee), 2), accountsMany(list.map((h) => h.treasury), 2)])
  // A SOL house's treasury holds SOL itself; any other house's is a token account of its mint.
  const items = []
  list.forEach((h, i) => {
    const fee = fees[i] ? fees[i].lamports : 0
    const t = treasuries[i]
    const native = h.mint === SOL
    const treasurySol = native && t ? t.lamports : 0
    const tokens = !native && t && t.data.length === 165 && pk(t.data, 0) === h.mint ? u64(t.data, 64) : 0n
    if (fee + treasurySol > 0) items.push({ h, mint: SOL, raw: BigInt(fee + treasurySol), kind: treasurySol ? (fee ? 'fees and fee-account SOL' : 'fees') : 'fee-account SOL' })
    if (tokens > 0n) items.push({ h, mint: h.mint, raw: tokens, kind: 'fees' })
  })
  log(`${ houses.length.toLocaleString() } houses, ${ list.length.toLocaleString() } run by a wallet, ${ items.length.toLocaleString() } balances to withdraw`)

  const mints = [...new Set(items.map((x) => x.mint).filter((m) => m !== SOL))]
  const [price, dec, sym, sol] = await Promise.all([prices(mints), decimals(mints), symbols(mints), solPrice()])
  return items.filter((x) => x.mint === SOL || (dec[x.mint] != null && price[x.mint])).map((x) => {
    const isSol = x.mint === SOL
    const amount = Number(x.raw) / 10 ** (isSol ? 9 : dec[x.mint])
    const value = amount * (isSol ? sol : price[x.mint])
    const name = NAMES[x.h.house] || `${ x.h.label } ${ shortMint(x.h.house) }`
    const elsewhere = [x.h.feeDest, x.h.treasuryDest].some((d) => d !== x.h.authority)
    return row(x.h.authority, 'auction-house-fees', `Unwithdrawn ${ x.kind } of ${ name }`, isSol ? 'SOL' : sym[x.mint], amount, value,
      elsewhere ? 'Pays out to the destination saved in the house, which you can change.' : '', value, isSol ? null : x.mint)
  })
}

module.exports = { key: 'auction-house-fees', scan }
