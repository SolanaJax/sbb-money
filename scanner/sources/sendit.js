// Sendit, the Solana lending app for memecoins (lend SOL, borrow against tokens), shut down on May 1, 2026 and its site
// is gone. SOL lent there is still paid back to the lender by its program (RedeemReserveCollateral, signed by the
// lender), out of the SOL each market has not lent out. Where borrowers still hold some of it, lenders are counted in part.
const { programAccounts, pk, u64 } = require('../lib/rpc')
const { prices, decimals, symbols } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = 'SenditXmUCHPeV6iyFoMY8dRNB4PofGKTfp52hEWpJx'
const WAD = 10n ** 18n

const u128 = (buf, offset) => u64(buf, offset) + (u64(buf, offset + 8) << 64n)

const scan = async (log) => {
  // Reserves (7,689 bytes, Solend's layout): token mint 42..74, not lent out 171..179, lent out 179..195 (u128 wads),
  // receipt tokens issued 259..267, protocol fees 373..389 (u128 wads).
  const reserves = new Map((await programAccounts(PROGRAM, [{ dataSize: 7689 }], { offset: 0, length: 389 })).map((r) => {
    const d = r.data
    const available = Number(u64(d, 171))
    const issued = Number(u64(d, 259))
    const total = available + Number((u128(d, 179) - u128(d, 373)) / WAD)
    return [r.pubkey, { mint: pk(d, 42), available, rate: issued ? total / issued : 0, owed: 0 }]
  }))
  // Each lender's account (88 bytes): lender 0..32, reserve 32..64, receipt tokens 64..72 (held for it by the program).
  // Paid out at the reserve's rate; checked against simulated RedeemReserveCollateral calls on mainnet, which pay ~2%
  // more as interest owed by borrowers is added first (that part is still lent out, so no more is counted).
  const loans = (await programAccounts(PROGRAM, [{ dataSize: 88 }], { offset: 0, length: 72 }))
    .map((a) => ({ owner: pk(a.data, 0), reserve: reserves.get(pk(a.data, 32)), raw: Number(u64(a.data, 64)) }))
    .filter((a) => a.raw > 0 && a.reserve)
  for (const l of loans) l.reserve.owed += l.raw * l.reserve.rate
  log(`${ reserves.size } reserves, ${ loans.length.toLocaleString() } lender accounts`)

  const mints = [...new Set(loans.map((l) => l.reserve.mint))]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  // One row per lender and token, across Sendit's markets.
  const byKey = new Map()
  for (const l of loans.filter((x) => isWallet(x.owner) && dec[x.reserve.mint] != null)) {
    const r = l.reserve
    const k = `${ l.owner } ${ r.mint }`
    const e = byKey.get(k) || { owner: l.owner, mint: r.mint, amount: 0, backed: 0 }
    const amount = l.raw * r.rate / 10 ** dec[r.mint]
    e.amount += amount
    e.backed += amount * Math.min(1, r.available / r.owed)
    byKey.set(k, e)
  }
  return [...byKey.values()].map((e) => row(e.owner, 'sendit', `${ sym[e.mint] } lent on Sendit`, sym[e.mint], e.amount,
    e.amount * (price[e.mint] || 0), '', e.backed * (price[e.mint] || 0), e.mint))
}

module.exports = { key: 'sendit', scan }
