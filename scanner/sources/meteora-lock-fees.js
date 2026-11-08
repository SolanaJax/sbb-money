// Trading fees on liquidity locked in Meteora's first AMM (Dynamic AMM, "DAMM v1"). Launchpads (Meteora's bonding
// curve, Moonshot and others) and coin creators lock pool tokens in a "lock escrow" that keeps earning the pool's
// trading fees for its owner, who can take them at any time ("claim_fee", signed by the owner), paid out in the pool's
// two tokens. Counted: escrows of constant product pools owned by a wallet, with no transaction for a year (an escrow
// is only touched when more is locked or fees are claimed, never by trades).
const { scanProgram, accountsMany, rpc, pool, memcmp, pk, u64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = 'Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB'
const IDLE_DAYS = 365
const CONSTANT_PRODUCT = 0
const PROFIT_DENOMINATOR = 10n ** 12n

const u128 = (buf, offset) => u64(buf, offset) + (u64(buf, offset + 8) << 64n)
const amountOf = (a) => (a && a.data.length >= 72 ? u64(a.data, 64) : 0n)
const supplyOf = (a) => (a && a.data.length >= 44 ? u64(a.data, 36) : 0n)
const isqrt = (n) => {
  if (n < 2n) return n
  let x = BigInt(Math.floor(Math.sqrt(Number(n))))
  while (x * x > n) x--
  while ((x + 1n) * (x + 1n) <= n) x++
  return x
}

const scan = async (log) => {
  // LockEscrow from 8: pool 0..32, owner 32..64, escrow vault 64..96, locked LP 97..105, LP per token at the last claim
  // 105..121 (u128, x 2^64), fees worked out but not yet paid 121..129.
  const locks = (await scanProgram(PROGRAM, [memcmp(0, discriminator('LockEscrow'))], { offset: 8, length: 129 }))
    .map((a) => ({ id: a.pubkey, pool: pk(a.data, 0), owner: pk(a.data, 32), vault: pk(a.data, 64), locked: u64(a.data, 97), lpPerToken: u128(a.data, 105), pending: u64(a.data, 121) }))
    .filter((l) => l.locked > 0n && isWallet(l.owner))
  log(`${ locks.length.toLocaleString() } lock escrows owned by wallets`)

  // Pool: LP mint 8, token mints 40 and 72, its two Meteora vaults 104 and 136 and its LP tokens of each 168 and 200,
  // curve type 874.
  const poolIds = [...new Set(locks.map((l) => l.pool))]
  const poolAccounts = await accountsMany(poolIds, 4)
  const pools = new Map()
  poolIds.forEach((id, i) => {
    const d = poolAccounts[i] && poolAccounts[i].data
    if (d && d.length > 874 && d[874] === CONSTANT_PRODUCT) pools.set(id, { lpMint: pk(d, 8), mints: [pk(d, 40), pk(d, 72)], vaults: [pk(d, 104), pk(d, 136)], vaultLps: [pk(d, 168), pk(d, 200)] })
  })
  // Vault: total amount 11, LP mint 115, locked profit tracker 1203 (last profit, last report, degradation per
  // second out of 10^12): the part of the profit still locked is not withdrawable yet.
  const now = BigInt(Math.floor(Date.now() / 1000))
  const vaultIds = [...new Set([...pools.values()].flatMap((p) => p.vaults))]
  const vaultAccounts = await accountsMany(vaultIds, 4)
  const vaults = new Map()
  vaultIds.forEach((id, i) => {
    const d = vaultAccounts[i] && vaultAccounts[i].data
    if (!d || d.length < 1227) return
    const elapsed = (now - u64(d, 1211)) * u64(d, 1219)
    const locked = elapsed >= PROFIT_DENOMINATOR ? 0n : u64(d, 1203) * (PROFIT_DENOMINATOR - elapsed) / PROFIT_DENOMINATOR
    vaults.set(id, { lpMint: pk(d, 115), withdrawable: u64(d, 11) - locked })
  })
  const keys = [...new Set([...[...pools.values()].flatMap((p) => [p.lpMint, ...p.vaultLps]), ...[...vaults.values()].map((v) => v.lpMint)])]
  const keyAccounts = await accountsMany(keys, 4)
  const byKey = new Map(keys.map((k, i) => [k, keyAccounts[i]]))
  // What the pool holds of each token, and its virtual price (sqrt(a * b) per LP token, x 2^64), as Meteora's SDK
  // works it out.
  for (const p of pools.values()) {
    const [va, vb] = p.vaults.map((v) => vaults.get(v))
    if (!va || !vb) continue
    p.reserves = [[p.vaultLps[0], va], [p.vaultLps[1], vb]].map(([lp, v]) => amountOf(byKey.get(lp)) * v.withdrawable / (supplyOf(byKey.get(v.lpMint)) || 1n))
    p.lpSupply = supplyOf(byKey.get(p.lpMint))
    p.price = p.lpSupply ? (isqrt(p.reserves[0] * p.reserves[1]) << 64n) / p.lpSupply : 0n
  }
  // Fee LP since the last claim: locked * (price - price then) / price, plus what was pending, at most what the escrow
  // holds; paid out as LP / supply of each reserve. Checked against simulated claim_fee calls on mainnet.
  const escrowVaults = await accountsMany(locks.map((l) => l.vault), 4)
  const owed = locks.flatMap((l, i) => {
    const p = pools.get(l.pool)
    if (!p || !p.price) return []
    let fee = (p.price > l.lpPerToken ? l.locked * (p.price - l.lpPerToken) / p.price : 0n) + l.pending
    const held = amountOf(escrowVaults[i])
    if (fee > held) fee = held
    return fee > 0n ? [{ ...l, mints: p.mints, amounts: p.reserves.map((r) => fee * r / p.lpSupply) }] : []
  })

  const mints = [...new Set(owed.flatMap((o) => o.mints))]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  const worth = (o) => o.mints.reduce((s, m, j) => s + (price[m] && dec[m] != null ? Number(o.amounts[j]) / 10 ** dec[m] * price[m] : 0), 0)
  const worthy = owed.filter((o) => worth(o) >= 0.01)
  const last = await pool(worthy, 4, (o) => rpc('getSignaturesForAddress', [o.id, { limit: 1 }]).then((s) => (s[0] ? s[0].blockTime || 0 : 0), () => null))
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  const idle = worthy.filter((o, i) => last[i] !== null && last[i] < cutoff)
  log(`${ owed.length.toLocaleString() } with fees, ${ idle.length.toLocaleString() } of those worth a cent or more untouched for a year`)
  // One row per wallet and token.
  const rows = new Map()
  for (const o of idle) {
    o.mints.forEach((m, j) => {
      if (!price[m] || dec[m] == null || !o.amounts[j]) return
      const k = `${ o.owner } ${ m }`
      const e = rows.get(k) || { owner: o.owner, mint: m, amount: 0 }
      e.amount += Number(o.amounts[j]) / 10 ** dec[m]
      rows.set(k, e)
    })
  }
  return [...rows.values()].map((e) => row(e.owner, 'meteora-lock-fees', `Fees from locked Meteora liquidity: ${ sym[e.mint] }`, sym[e.mint], e.amount,
    e.amount * price[e.mint], 'Trading fees earned by pool tokens this wallet has locked on Meteora (Dynamic AMM), never claimed. Claiming pays them out.',
    e.amount * price[e.mint], e.mint))
}

module.exports = { key: 'meteora-lock-fees', scan }
