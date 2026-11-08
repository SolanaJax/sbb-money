// Trading fees from liquidity locked with Raydium's "Burn & Earn". Locked liquidity stays in the pool forever, but its
// share of the pool's trading fees goes to whoever holds the "Raydium Fee Key" NFT made when it was locked. Memecoin
// launchers (Raydium LaunchLab, bonk.fun and many coin creators) lock liquidity this way, and many never collect.
// Collecting ("collect_cp_fees" for standard pools, "collect_clmm_fees_and_rewards" for concentrated ones, signed by
// the fee key's holder) pays the fees out in the pool's two tokens. Counted: locks whose fees were not collected for a
// year (each lock keeps the epoch of its last collect), with the fee key held by a wallet. Rewards some concentrated
// pools also pay are not counted.
const { PublicKey } = require('@solana/web3.js')
const { scanProgram, rpc, accountsMany, memcmp, pk, u64, pool } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = 'LockrWmn6K5twhz3y9w1dQERbmgSaRkfnTeTKbpofwE'
const CLMM = new PublicKey('CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK')
const NONE = '11111111111111111111111111111111'
// An epoch is 432,000 slots, a bit over 2 days: 183 epochs are at least a year.
const IDLE_EPOCHS = 183
const Q128 = 1n << 128n
const TICK_ARRAY_SIZE = 10240

const u128 = (buf, offset) => u64(buf, offset) + (u64(buf, offset + 8) << 64n)
const balanceOf = (a) => (a && a.data.length >= 72 ? u64(a.data, 64) : 0n)

// Locks in standard (CPMM) pools. The fee share of the locked LP: the LP's claim on sqrt(k) grows with fees, so of the
// locked LP a part 1 - sqrt(last k / k) * supply / last supply is fees, paid out as LP / supply of each reserve.
const cpmmOwed = async (epoch) => {
  // LockedCpLiquidityState from 8: locked LP 0..8, last LP supply 24..32, last k 32..48, epoch of the last collect
  // 48..56, pool 56..88, fee key mint 88..120.
  const locks = (await scanProgram(PROGRAM, [memcmp(0, discriminator('LockedCpLiquidityState'))], { offset: 8, length: 120 }))
    .map((a) => ({ locked: u64(a.data, 0), lastLp: u64(a.data, 24), lastK: u128(a.data, 32), epoch: Number(u64(a.data, 48)), pool: pk(a.data, 56), nft: pk(a.data, 88) }))
    .filter((l) => l.epoch < epoch - IDLE_EPOCHS && l.locked > 0n && l.lastLp > 0n)
  // CPMM pool: vaults 72..136, mints 168..232, LP supply 333, fees owed to the protocol, the fund and the pool's
  // creator 341..373 and 397..413 (creator fees only when 390 is set). These are not part of the reserves.
  const poolIds = [...new Set(locks.map((l) => l.pool))]
  const poolAccounts = await accountsMany(poolIds, 4)
  const pools = new Map()
  poolIds.forEach((id, i) => {
    const d = poolAccounts[i] && poolAccounts[i].data
    if (!d || d.length < 413) return
    const creator = d[390] ? [u64(d, 397), u64(d, 405)] : [0n, 0n]
    pools.set(id, { vaults: [pk(d, 72), pk(d, 104)], mints: [pk(d, 168), pk(d, 200)], lp: u64(d, 333), held: [u64(d, 341) + u64(d, 357) + creator[0], u64(d, 349) + u64(d, 365) + creator[1]] })
  })
  const vaultKeys = [...pools.values()].flatMap((p) => p.vaults)
  const vaultAccounts = await accountsMany(vaultKeys, 4)
  const balance = new Map(vaultKeys.map((v, i) => [v, balanceOf(vaultAccounts[i])]))
  return locks.flatMap((l) => {
    const p = pools.get(l.pool)
    if (!p || !p.lp) return []
    const [x, y] = p.vaults.map((v, j) => balance.get(v) - p.held[j])
    if (x <= 0n || y <= 0n) return []
    const feeLp = Number(l.locked) * (1 - Math.sqrt(Number(l.lastK) / Number(x * y)) * Number(p.lp) / Number(l.lastLp))
    return feeLp >= 1 ? [{ nft: l.nft, mints: p.mints, amounts: [feeLp * Number(x) / Number(p.lp), feeLp * Number(y) / Number(p.lp)] }] : []
  })
}

// Locks of concentrated (CLMM) positions: the fees owed at the position's last update, plus its liquidity times the
// growth of fees per unit of liquidity inside its range since then (the usual concentrated liquidity sums).
const clmmOwed = async (epoch) => {
  // LockedClmmPositionState from 8: position 65..97, fee key mint 129..161, epoch of the last collect 161..169.
  const locks = (await scanProgram(PROGRAM, [memcmp(0, discriminator('LockedClmmPositionState'))], { offset: 8, length: 169 }))
    .map((a) => ({ position: pk(a.data, 65), nft: pk(a.data, 129), epoch: Number(u64(a.data, 161)) }))
    .filter((l) => l.epoch < epoch - IDLE_EPOCHS)
  // PersonalPositionState: pool 41..73, ticks 73..81, liquidity 81..97, fee growth inside at the last update
  // 97..129, fees owed then 129..145.
  const positionAccounts = await accountsMany(locks.map((l) => l.position), 4)
  const positions = locks.flatMap((l, i) => {
    const d = positionAccounts[i] && positionAccounts[i].data
    return d && d.length >= 145 ? [{ nft: l.nft, pool: pk(d, 41), ticks: [d.readInt32LE(73), d.readInt32LE(77)], liquidity: u128(d, 81), last: [u128(d, 97), u128(d, 113)], owed: [u64(d, 129), u64(d, 137)] }] : []
  })
  // PoolState: mints 73..137, tick spacing 235, current tick 269, fee growth global 277..309.
  const poolIds = [...new Set(positions.map((p) => p.pool))]
  const poolAccounts = await accountsMany(poolIds, 4)
  const pools = new Map(poolIds.flatMap((id, i) => {
    const d = poolAccounts[i] && poolAccounts[i].data
    return d && d.length >= 309 ? [[id, { mints: [pk(d, 73), pk(d, 105)], spacing: d.readUInt16LE(235), tick: d.readInt32LE(269), global: [u128(d, 277), u128(d, 293)] }]] : []
  }))
  // Tick arrays: 60 ticks each, at PDA ['tick_array', pool, first tick (i32, big-endian)].
  const startOf = (tick, spacing) => Math.floor(tick / (spacing * 60)) * spacing * 60
  const arrayKey = (pool, start) => {
    const b = Buffer.alloc(4)
    b.writeInt32BE(start)
    return PublicKey.findProgramAddressSync([Buffer.from('tick_array'), new PublicKey(pool).toBuffer(), b], CLMM)[0].toBase58()
  }
  const keys = new Set()
  for (const p of positions) {
    const pool = pools.get(p.pool)
    if (!pool) continue
    p.arrays = p.ticks.map((t) => arrayKey(p.pool, startOf(t, pool.spacing)))
    p.arrays.forEach((k) => keys.add(k))
  }
  const arrayList = [...keys]
  const arrayAccounts = await accountsMany(arrayList, 4)
  const arrays = new Map(arrayList.map((k, i) => [k, arrayAccounts[i]]))
  // TickArrayState (10,240 bytes): first tick 40, ticks of 168 bytes from 44, fee growth outside the tick at +36, +52.
  const outside = (key, tick, spacing) => {
    const a = arrays.get(key)
    if (!a || a.data.length !== TICK_ARRAY_SIZE) return null
    const o = 44 + ((tick - a.data.readInt32LE(40)) / spacing) * 168
    return [u128(a.data, o + 36), u128(a.data, o + 52)]
  }
  return positions.flatMap((p) => {
    const pool = pools.get(p.pool)
    if (!pool || !p.arrays) return []
    const lower = outside(p.arrays[0], p.ticks[0], pool.spacing)
    const upper = outside(p.arrays[1], p.ticks[1], pool.spacing)
    if (!lower || !upper) return []
    const amounts = [0, 1].map((j) => {
      const g = pool.global[j]
      const below = pool.tick >= p.ticks[0] ? lower[j] : g - lower[j]
      const above = pool.tick < p.ticks[1] ? upper[j] : g - upper[j]
      const inside = (((g - below - above) % Q128) + Q128) % Q128
      return Number(p.owed[j] + ((p.liquidity * ((((inside - p.last[j]) % Q128) + Q128) % Q128)) >> 64n))
    })
    return amounts.some((a) => a > 0) ? [{ nft: p.nft, mints: pool.mints, amounts }] : []
  })
}

const scan = async (log) => {
  const { epoch } = await rpc('getEpochInfo', [])
  const cpmm = await cpmmOwed(epoch)
  const clmm = await clmmOwed(epoch)
  const owed = [...cpmm, ...clmm]
  log(`${ cpmm.length.toLocaleString() } standard and ${ clmm.length.toLocaleString() } concentrated locks with fees owed, not collected for a year`)

  // Who holds each fee key, from Helius's asset API (1,000 a call); for keys it has no owner for (those made without
  // metadata), the owner of the token account holding it.
  const holder = new Map()
  for (let i = 0; i < owed.length; i += 1000) {
    const assets = await rpc('getAssetBatch', { ids: owed.slice(i, i + 1000).map((o) => o.nft) })
    for (const a of assets || []) if (a && a.ownership && a.ownership.owner && !a.burnt) holder.set(a.id, a.ownership.owner)
  }
  const unknown = [...new Set(owed.map((o) => o.nft))].filter((m) => !holder.has(m))
  const held = await pool(unknown, 4, (m) => rpc('getTokenLargestAccounts', [m]).then((r) => (r.value.find((a) => a.amount === '1') || {}).address, () => null))
  const heldAccounts = await accountsMany(held.map((a) => a || NONE), 4)
  unknown.forEach((m, i) => { if (held[i] && heldAccounts[i] && heldAccounts[i].data.length >= 64) holder.set(m, pk(heldAccounts[i].data, 32)) })
  const mints = [...new Set(owed.flatMap((o) => o.mints))]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  // One row per wallet and token.
  const byKey = new Map()
  for (const o of owed) {
    const owner = holder.get(o.nft)
    if (!owner || !isWallet(owner)) continue
    o.mints.forEach((m, j) => {
      if (dec[m] == null || !price[m] || !o.amounts[j]) return
      const k = `${ owner } ${ m }`
      const e = byKey.get(k) || { owner, mint: m, amount: 0 }
      e.amount += o.amounts[j] / 10 ** dec[m]
      byKey.set(k, e)
    })
  }
  log(`${ new Set([...byKey.values()].map((e) => e.owner)).size.toLocaleString() } wallets holding their fee keys`)
  return [...byKey.values()].map((e) => row(e.owner, 'raydium-locked-fees', `Fees from locked Raydium liquidity: ${ sym[e.mint] }`, sym[e.mint], e.amount,
    e.amount * price[e.mint], 'Trading fees earned by liquidity locked on Raydium (Burn & Earn), for the "Raydium Fee Key" this wallet holds. Collecting pays them out.',
    e.amount * price[e.mint], e.mint))
}

module.exports = { key: 'raydium-locked-fees', scan }
