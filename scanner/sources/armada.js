// Deposits in Armada's liquidity vaults (Mithraic Labs' CLP vaults on Orca Whirlpools). Depositors hold the vault's LP
// tokens; "withdraw" burns them for their part of both tokens, idle and in the vault's Orca positions.
const { scanProgram, accountsMany, memcmp, pk, u64, pool } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols, SOL } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = 'ArmN3Av2boBg8pkkeCK9UuCN9zSUVc2UQg1qR2sKwm8d'
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const NONE = '11111111111111111111111111111111'
const U32_MAX = 4294967295

const u128 = (buf, o) => buf.readBigUInt64LE(o) + (buf.readBigUInt64LE(o + 8) << 64n)

// Token amounts of a Whirlpool position at the pool's price: liquidity 72..88, ticks 88..92 and 92..96.
const positionAmounts = (p, sqrtPrice) => {
  const L = Number(u128(p, 72))
  const lo = Math.sqrt(1.0001 ** p.readInt32LE(88))
  const hi = Math.sqrt(1.0001 ** p.readInt32LE(92))
  if (sqrtPrice <= lo) return [L * (hi - lo) / (lo * hi), 0]
  if (sqrtPrice >= hi) return [0, L * (hi - lo)]
  return [L * (hi - sqrtPrice) / (sqrtPrice * hi), L * (sqrtPrice - lo)]
}

const scan = async (log) => {
  // ClpVault: whirlpool 40..72, LP mint 72..104, mint A 120..152, vault A 152..184, mint B 184..216, vault B 216..248,
  // withdrawal fee 264..268 (share of u32 max), positions from 520, 320 bytes each, key first.
  const vaults = (await scanProgram(PROGRAM, [memcmp(0, discriminator('ClpVault'))], { offset: 0, length: 2120 })).map((v) => ({
    key: v.pubkey,
    clp: pk(v.data, 40),
    lpMint: pk(v.data, 72),
    mintA: pk(v.data, 120),
    vaultA: pk(v.data, 152),
    mintB: pk(v.data, 184),
    vaultB: pk(v.data, 216),
    keep: 1 - v.data.readUInt32LE(264) / U32_MAX,
    positions: [0, 1, 2, 3, 4].map((i) => pk(v.data, 520 + i * 320)).filter((k) => k !== NONE)
  }))
  const keys = vaults.flatMap((v) => [v.clp, v.lpMint, v.vaultA, v.vaultB, ...v.positions])
  const got = await accountsMany(keys, 4)
  const acc = new Map(keys.map((k, i) => [k, got[i]]))

  // Whirlpool: sqrt price (Q64.64) 65..81.
  for (const v of vaults) {
    const w = acc.get(v.clp)
    const lp = acc.get(v.lpMint)
    v.supply = lp ? Number(u64(lp.data, 36)) : 0
    v.totalA = acc.get(v.vaultA) ? Number(u64(acc.get(v.vaultA).data, 64)) : 0
    v.totalB = acc.get(v.vaultB) ? Number(u64(acc.get(v.vaultB).data, 64)) : 0
    const sqrtPrice = w ? Number(u128(w.data, 65)) / 2 ** 64 : 0
    for (const k of v.positions) {
      if (!acc.get(k) || !sqrtPrice) continue
      const [a, b] = positionAmounts(acc.get(k).data, sqrtPrice)
      v.totalA += a
      v.totalB += b
    }
  }
  const live = vaults.filter((v) => v.supply > 0 && (v.totalA > 0 || v.totalB > 0))

  const held = []
  await pool(live, 3, async (v) => {
    const holders = await scanProgram(TOKEN, [{ dataSize: 165 }, memcmp(0, v.lpMint)], { offset: 32, length: 40 })
    for (const h of holders) {
      const owner = pk(h.data, 0)
      const raw = u64(h.data, 32)
      if (raw > 0n && isWallet(owner)) held.push({ owner, v, part: Number(raw) / v.supply * v.keep })
    }
  })
  log(`${ vaults.length } vaults, ${ live.length } holding tokens, ${ held.length.toLocaleString() } LP holdings`)

  const mints = [...new Set(live.flatMap((v) => [v.mintA, v.mintB]))]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  const label = (m) => (m === SOL ? 'SOL' : sym[m])
  const rows = []
  for (const h of held) {
    const pair = `${ label(h.v.mintA) }/${ label(h.v.mintB) }`
    for (const [mint, total] of [[h.v.mintA, h.v.totalA], [h.v.mintB, h.v.totalB]]) {
      if (!total || dec[mint] == null) continue
      const amount = total * h.part / 10 ** dec[mint]
      const value = amount * (price[mint] || 0)
      rows.push(row(h.owner, 'armada', `Armada liquidity vault ${ pair }: ${ label(mint) }`, label(mint), amount, value, '', value, mint === SOL ? null : mint))
    }
  }
  return rows
}

module.exports = { key: 'armada', scan }
