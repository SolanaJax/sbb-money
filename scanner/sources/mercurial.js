// Mercurial's stable pools (2021-22, before Mercurial became Meteora): LP tokens still in wallets, or staked in
// Meteora's farm program for these pools. "Remove liquidity" burns the LP for its share of every token in the pool,
// with no fee; the farm's "withdraw" gives the staked LP back first.
const { programAccounts, scanProgram, accountsMany, memcmp, pk, u64, pool } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = 'MERLuDFBMmsHnsBPZw2sDQZHvXFMwp8EdjudcU2HKky'
const FARMS = 'FarmuwXPWXvefWUeqFAa5w6rifLkq5X6E8bimYvrhCB1'
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'

const scan = async (log) => {
  // Pool (stable-swap-n-pool-js, state.ts): number of tokens 27, token vaults 71 (4 x 32), LP mint 199.
  const pools = (await programAccounts(PROGRAM, [{ dataSize: 265 }], { offset: 0, length: 265 })).map((a) => {
    const n = a.data.readUInt32LE(27)
    return { key: a.pubkey, vaults: Array.from({ length: n }, (_, i) => pk(a.data, 71 + 32 * i)), lpMint: pk(a.data, 199) }
  })
  const keys = pools.flatMap((p) => [...p.vaults, p.lpMint])
  const got = await accountsMany(keys, 4)
  const acc = new Map(keys.map((k, i) => [k, got[i]]))
  for (const p of pools) {
    p.tokens = p.vaults.map((v) => acc.get(v) && { mint: pk(acc.get(v).data, 0), amount: u64(acc.get(v).data, 64) })
    p.supply = acc.get(p.lpMint) ? u64(acc.get(p.lpMint).data, 36) : 0n
  }
  const live = pools.filter((p) => p.supply > 0n && p.tokens.every(Boolean) && p.tokens.some((t) => t.amount > 0n))
  const byLp = new Map(live.map((p) => [p.lpMint, p]))

  const held = []
  await pool(live, 3, async (p) => {
    const holders = await scanProgram(TOKEN, [{ dataSize: 165 }, memcmp(0, p.lpMint)], { offset: 32, length: 40 })
    for (const h of holders) {
      const raw = u64(h.data, 32)
      if (raw > 0n && isWallet(pk(h.data, 0))) held.push({ owner: pk(h.data, 0), p, raw, where: 'LP' })
    }
  })
  // Meteora farm users: pool 8, owner 40, staked 120. Farm pools: staking mint 41.
  const farms = await scanProgram(FARMS, [memcmp(0, discriminator('Pool'))], { offset: 41, length: 32 })
  const farmLp = new Map(farms.map((f) => [f.pubkey, byLp.get(pk(f.data, 0))]).filter(([, p]) => p))
  let staked = 0
  for (const f of farmLp.keys()) {
    for (const u of await programAccounts(FARMS, [memcmp(0, discriminator('User')), memcmp(8, f)], { offset: 40, length: 88 })) {
      const raw = u64(u.data, 80)
      if (raw > 0n && isWallet(pk(u.data, 0))) { held.push({ owner: pk(u.data, 0), p: farmLp.get(f), raw, where: 'LP staked in its Meteora farm' }); staked++ }
    }
  }
  log(`${ pools.length } pools, ${ live.length } holding tokens, ${ held.length.toLocaleString() } holdings (${ staked } staked in farms)`)

  const mints = [...new Set(live.flatMap((p) => p.tokens.map((t) => t.mint)))]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  const rows = []
  for (const h of held) {
    const name = h.p.tokens.map((t) => sym[t.mint]).join('/')
    for (const t of h.p.tokens) {
      if (t.amount === 0n || dec[t.mint] == null) continue
      const amount = Number(t.amount * h.raw / h.p.supply) / 10 ** dec[t.mint]
      const value = amount * (price[t.mint] || 0)
      rows.push(row(h.owner, 'mercurial', `Mercurial stable pool ${ name } (${ h.where }): ${ sym[t.mint] }`, sym[t.mint], amount, value, '', value, t.mint))
    }
  }
  return rows
}

module.exports = { key: 'mercurial', scan }
