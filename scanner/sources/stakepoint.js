// Tokens staked or locked in StakePoint pools whose lockup has ended. The staker can withdraw them ("withdraw") at any
// time. StakePoint keeps a platform fee on withdrawals (2% of the tokens plus 0.012 SOL in November 2026); rows are
// net of the token fee, read from the platform account.
const { PublicKey } = require('@solana/web3.js')
const { scanProgram, accounts, accountsMany, memcmp, pk, u64, i64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = 'gLHaGJsZ6G7AXZxoDL9EsSWkRbKAWhFHi73gVfNXuzK'

// Project / Project1 (Borsh, so offsets after each optional key shift): token mint 40..72, staking vault 80..112, then
// the fields up to the pause flags. Project1 has a reward mint and its decimals before the optional keys, and u128
// reward counters.
const project = (d, v1) => {
  let o = v1 ? 177 : 144
  const skipOption = () => { o += d[o] ? 33 : 1 }
  skipOption()
  skipOption()
  const totalStaked = u64(d, o)
  o += 8 + 8 + (v1 ? 16 : 8) + 8 + 1 + 8
  const lockup = Number(u64(d, o))
  o += 8 + 8 + 8 + 8 + 8 + (v1 ? 16 : 8) + 8 + 8 + 8
  skipOption()
  o += 8
  return { mint: pk(d, 40), vault: pk(d, 80), totalStaked, lockup, paused: d[o] === 1 || d[o + 2] === 1 }
}

const scan = async (log) => {
  const [platform] = PublicKey.findProgramAddressSync([Buffer.from('platform_v2')], new PublicKey(PROGRAM))
  // Platform: admin 8..40, fee collector 40..72, token fee (bps) 72..80.
  const [plat] = await accounts([platform.toBase58()])
  const keep = 1 - Number(u64(plat.data, 72)) / 1e4

  const projects = new Map()
  for (const [type, v1] of [['Project', false], ['Project1', true]]) {
    for (const a of await scanProgram(PROGRAM, [memcmp(0, discriminator(type))], { offset: 0, length: 400 })) projects.set(a.pubkey, project(a.data, v1))
  }
  const list = [...projects.values()]
  const vaults = await accountsMany(list.map((p) => p.vault), 4)
  // A vault holding less than its pool's stakes pays each staker their part of what it has.
  list.forEach((p, i) => {
    const bal = vaults[i] ? u64(vaults[i].data, 64) : 0n
    p.cover = p.totalStaked > 0n && bal < p.totalStaked ? Number(bal) / Number(p.totalStaked) : 1
  })

  // Stake / Stake1 (address from "stake" + project + user): user 8..40, project 40..72, amount 72..80, last staked
  // 80..88. It unlocks lockup seconds after the last stake.
  const now = Date.now() / 1000
  const stakes = []
  for (const type of ['Stake', 'Stake1']) {
    for (const s of await scanProgram(PROGRAM, [memcmp(0, discriminator(type))], { offset: 0, length: 88 })) {
      const p = projects.get(pk(s.data, 40))
      const raw = u64(s.data, 72)
      if (!p || p.paused || raw === 0n || Number(i64(s.data, 80)) + p.lockup > now) continue
      stakes.push({ owner: pk(s.data, 8), mint: p.mint, raw: Number(raw) * p.cover * keep })
    }
  }
  log(`${ projects.size.toLocaleString() } pools, ${ stakes.length.toLocaleString() } stakes past their lockup`)

  const mints = [...new Set(stakes.map((s) => s.mint))]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  const byKey = new Map()
  for (const s of stakes) {
    if (!isWallet(s.owner) || dec[s.mint] == null) continue
    const k = `${ s.owner } ${ s.mint }`
    const e = byKey.get(k) || { owner: s.owner, mint: s.mint, n: 0, amount: 0 }
    e.n++
    e.amount += s.raw / 10 ** dec[s.mint]
    byKey.set(k, e)
  }
  return [...byKey.values()].map((e) => {
    const value = e.amount * (price[e.mint] || 0)
    return row(e.owner, 'stakepoint', `Unlocked on StakePoint, not withdrawn: ${ sym[e.mint] }`, sym[e.mint], e.amount, value, '', value, e.mint)
  })
}

module.exports = { key: 'stakepoint', scan }
