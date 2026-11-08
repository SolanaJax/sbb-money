// Liquid staking tokens from SPL stake pools nobody runs any more: no market price (so trackers show $0), and the pool
// not updated for 30+ epochs (a pool someone runs updates every epoch). Exchanges' own private pools have no market
// price either, but they are kept up to date, so they are left out. The pool still holds the staked SOL behind each
// token, and the stake pool program still pays it out to the holder. Valued at the pool's own rate (SOL / tokens).
const { programAccounts, rpc, memcmp, pk, u64 } = require('../lib/rpc')
const { prices, symbols, solPrice } = require('../lib/prices')
const { isWallet, row, shortMint } = require('../lib/rows')

const POOLS = 'SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy'
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const MIN_POOL_LAMPORTS = 10n * 1_000_000_000n
const STALE_EPOCHS = 30n

const scan = async (log) => {
  const current = BigInt((await rpc('getEpochInfo')).epoch)
  // Stake pool: pool mint 162..194, total lamports 258..266, pool token supply 266..274, last update epoch 274..282.
  const pools = (await programAccounts(POOLS, [{ dataSize: 611 }], { offset: 0, length: 282 }))
    .map((p) => ({ mint: pk(p.data, 162), lamports: u64(p.data, 258), supply: u64(p.data, 266), updated: u64(p.data, 274) }))
    .filter((p) => p.supply > 0n && p.lamports >= MIN_POOL_LAMPORTS && current - p.updated >= STALE_EPOCHS)
  const price = await prices(pools.map((p) => p.mint))
  const unpriced = pools.filter((p) => !price[p.mint])
  const sym = await symbols(unpriced.map((p) => p.mint))
  log(`${ pools.length } stake pools with 10+ SOL not updated for ${ STALE_EPOCHS }+ epochs, ${ unpriced.length } with no market price: ${ unpriced.map((p) => `${ sym[p.mint] } (${ Math.round(Number(p.lamports) / 1e9) } SOL, last updated ${ current - p.updated } epochs ago)`).join(', ') }`)
  const sol = await solPrice()
  const rows = []
  for (const p of unpriced) {
    const rate = Number(p.lamports) / Number(p.supply)
    const holders = await programAccounts(TOKEN, [{ dataSize: 165 }, memcmp(0, p.mint)], { offset: 32, length: 40 })
    for (const h of holders) {
      const raw = u64(h.data, 32)
      const owner = pk(h.data, 0)
      if (raw === 0n || !isWallet(owner)) continue
      const amount = Number(raw) / 1e9
      const symbol = sym[p.mint] || shortMint(p.mint)
      rows.push(row(owner, 'dead-lsts', `${ symbol } in wallet (staked SOL from a pool with no market price)`, symbol, amount, amount * rate * sol))
    }
  }
  return rows
}

module.exports = { key: 'dead-lsts', scan }
