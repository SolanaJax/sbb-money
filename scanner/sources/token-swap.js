// LP tokens of pools on Solana's own token-swap program (SPL Token Swap, the AMM early 2021 projects and Serum's swap
// used) and on Penguin Finance's copy of it (2022; its site png.fi is up for sale). "Withdraw all token types" burns
// the LP for its share of both tokens, less the pool's owner withdraw fee.
const { programAccounts, scanProgram, accountsMany, memcmp, pk, u64, pool } = require('../lib/rpc')
const { prices, decimals, symbols, SOL } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAMS = [['SwaPpA9LAaLfeLi3a68M4DjnLqgtticKg6CnyNwgAC8', 'Token Swap'], ['PSwapMdSai8tjrEXcxFeQth87xC4rRsa4VA5mhGhXkP', 'Penguin']]
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'

const scan = async (log) => {
  // Pool (spl-token-swap state): vault A 35, vault B 67, LP mint 99, mint A 131, mint B 163, LP fee account 195,
  // owner withdraw fee numerator 259 and denominator 267.
  const pools = []
  for (const [program, name] of PROGRAMS) {
    for (const a of await programAccounts(program, [{ dataSize: 324 }], { offset: 0, length: 275 })) {
      const den = u64(a.data, 267)
      pools.push({ name, vaultA: pk(a.data, 35), vaultB: pk(a.data, 67), lpMint: pk(a.data, 99), mintA: pk(a.data, 131), mintB: pk(a.data, 163), feeAccount: pk(a.data, 195), keep: den > 0n ? 1 - Number(u64(a.data, 259)) / Number(den) : 1 })
    }
  }
  const keys = pools.flatMap((p) => [p.vaultA, p.vaultB, p.lpMint])
  const got = await accountsMany(keys, 4)
  const acc = new Map(keys.map((k, i) => [k, got[i]]))
  const amountOf = (k) => (acc.get(k) && acc.get(k).data.length === 165 ? u64(acc.get(k).data, 64) : 0n)
  for (const p of pools) {
    p.totalA = amountOf(p.vaultA)
    p.totalB = amountOf(p.vaultB)
    p.supply = acc.get(p.lpMint) && acc.get(p.lpMint).data.length === 82 ? u64(acc.get(p.lpMint).data, 36) : 0n
  }
  const mints = [...new Set(pools.flatMap((p) => [p.mintA, p.mintB]))]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  // Only pools holding something with a price are worth asking for holders.
  const usd = (mint, raw) => (dec[mint] == null ? 0 : Number(raw) / 10 ** dec[mint] * (price[mint] || 0))
  const live = pools.filter((p) => p.supply > 0n && usd(p.mintA, p.totalA) + usd(p.mintB, p.totalB) >= 1)

  const held = []
  await pool(live, 3, async (p) => {
    const holders = await scanProgram(TOKEN, [{ dataSize: 165 }, memcmp(0, p.lpMint)], { offset: 32, length: 40 })
    for (const h of holders) {
      const raw = u64(h.data, 32)
      // The pool's own fee account pays no withdraw fee, but it is owned by whoever set the pool up: still a wallet.
      if (raw > 0n && isWallet(pk(h.data, 0))) held.push({ owner: pk(h.data, 0), p, raw, keep: h.pubkey === p.feeAccount ? 1 : p.keep })
    }
  })
  log(`${ pools.length } pools, ${ live.length } holding priced tokens, ${ held.length.toLocaleString() } LP holdings`)

  const label = (m) => (m === SOL ? 'SOL' : sym[m])
  const rows = []
  for (const h of held) {
    const pair = `${ label(h.p.mintA) }/${ label(h.p.mintB) }`
    for (const [mint, total] of [[h.p.mintA, h.p.totalA], [h.p.mintB, h.p.totalB]]) {
      if (total === 0n || dec[mint] == null) continue
      const amount = Number(total * h.raw / h.p.supply) / 10 ** dec[mint] * h.keep
      const value = amount * (price[mint] || 0)
      rows.push(row(h.owner, 'token-swap', `${ h.p.name } pool ${ pair }: ${ label(mint) }`, label(mint), amount, value, '', value, mint === SOL ? null : mint))
    }
  }
  return rows
}

module.exports = { key: 'token-swap', scan }
