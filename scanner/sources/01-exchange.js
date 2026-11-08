// 01 Exchange, the 2022 Solana trading app (perps, lending), now shut down. Its program still pays each trading
// account's balance out in USDC (RedeemUsdc, signed by the account's owner): USDC deposits with interest, other tokens
// at the fixed closing prices it set, less anything borrowed. These accounts have not been paid out yet.
const { scanProgram, accounts, memcmp, pk, u64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = 'Zo1ggzTUKMY5bYnDvT5mtVeZxzf2FaLTbKkmvGUhUQk'
const STATE = '71yykwxq1zQqy99PgRsgZJXi2HHK2UDx9G4va7pH6qRv'
const WINDDOWN = 'Dwi4TnaYJTMUkVaHQgfKq6QzuWsyFSJwMxzkTemTLrvt'
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const MAX_COLLATERALS = 25
const EMPTY = '11111111111111111111111111111111'

// Fixed point numbers with 48 fractional bits, stored as i128.
const fixed = (buf, offset) => Number(buf.readBigUInt64LE(offset) + (buf.readBigInt64LE(offset + 8) << 64n)) / 2 ** 48

const scan = async (log) => {
  const [state] = await accounts([STATE])
  const [cache, winddown] = await accounts([pk(state.data, 41), WINDDOWN])
  // State: vaults 313 + 32i, collateral info 1113 + 497i (mint, then decimals at +56). Cache: borrow cache 10133 + 72i
  // (supply multiplier +32, borrow multiplier +48). Wind-down: closing price per whole token in USDC (1e6) 417 + 8i.
  // Payouts checked against simulated RedeemUsdc calls on mainnet for USDC, SOL, BTC, USDT, weETH, UST, mSOL and SRM.
  const collaterals = []
  for (let i = 0; i < MAX_COLLATERALS; i++) {
    const info = 1113 + 497 * i
    const mint = pk(state.data, info)
    if (mint === EMPTY) continue
    collaterals.push({
      i,
      vault: pk(state.data, 313 + 32 * i),
      decimals: state.data[info + 56],
      supplyMultiplier: fixed(cache.data, 10133 + 72 * i + 32),
      borrowMultiplier: fixed(cache.data, 10133 + 72 * i + 48),
      price: mint === USDC ? 1 : Number(u64(winddown.data, 417 + 8 * i)) / 1e6
    })
  }
  const usdcVault = collaterals.find((c) => c.i === 0).vault

  // Margin: owner 9..41, balances 41 + 16i (fixed point, in units before interest).
  const margins = await scanProgram(PROGRAM, [memcmp(0, discriminator('Margin'))], { offset: 0, length: 41 + 16 * MAX_COLLATERALS })
  const owed = []
  for (const m of margins) {
    let usd = 0
    for (const c of collaterals) {
      const balance = fixed(m.data, 41 + 16 * c.i)
      if (balance === 0) continue
      usd += balance * (balance > 0 ? c.supplyMultiplier : c.borrowMultiplier) / 10 ** c.decimals * c.price
    }
    if (usd > 0) owed.push({ owner: pk(m.data, 9), usd })
  }
  const [vault] = await accounts([usdcVault])
  const held = Number(u64(vault.data, 64)) / 1e6
  const total = owed.reduce((s, o) => s + o.usd, 0)
  const share = total ? Math.min(1, held / total) : 0
  log(`${ margins.length.toLocaleString() } trading accounts, ${ owed.length.toLocaleString() } still owed ${ Math.round(total).toLocaleString() } USDC; the program holds ${ Math.round(held).toLocaleString() } USDC`)

  const usdc = (await prices([USDC]))[USDC] || 1
  return owed.filter((o) => isWallet(o.owner)).map((o) => row(o.owner, '01-exchange', '01 Exchange balance, paid out in USDC',
    'USDC', o.usd, o.usd * usdc, '', o.usd * usdc * share, USDC))
}

module.exports = { key: '01-exchange', scan }
