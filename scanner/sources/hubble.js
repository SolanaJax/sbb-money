// Hubble, the 2022 Solana borrowing app behind the USDH stablecoin. Its team moved on to Kamino, but the program still
// runs and still pays out: collateral left in loans (WithdrawCollateral, once any USDH borrowed is paid back), USDH and
// liquidation rewards in its stability pool (StabilityWithdraw, HarvestLiquidationGains), and the USDH earned by staked
// HBB (StakingHarvestReward). Hubble's own swap (PsmBurn) turns USDH into USDC for a 0.5% fee. Positions use the site's
// own labels, since the site lists Hubble too (build-index.js keeps only what it lacks).
const { scanProgram, programAccounts, accounts, memcmp, pk, u64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = 'HubbLeXBb7qyLHt3x7gvYaRrxQmmgExb7fCJgDqFuB6T'
const BORROWING_VAULTS = 'EUEukBTF2X4gtFzkAJaqBcxUVbrSLn2yxLDBuKJj5JoZ'
const STABILITY_POOL = '245U3MMJ57YDGUSYRQxsJurqUhnXK4mjjvavbrvSn3uh'
const STAKING_POOL = '5YPVVnBGYhribwt4UHCRWNKRs28DdgUgXQj8VrWikBP7'
const USDH = 'USDH1SM1ojwWUga67PGrgFWUHibbjqMvuMaDkRJTgkX'
const EMPTY = '11111111111111111111111111111111'
const PRECISION = 10n ** 15n
const SCALE = 10n ** 9n
// Stability pool tokens: SOL, ETH, BTC, SRM, RAY, FTT, HBB, mSOL, USDH. HBB has no price, so it is left out.
const STABILITY_TOKENS = 9
const HBB = 6
// Where each of those sits in a provider's pending gains (stored in a different order).
const PENDING_AT = [890, 898, 906, 914, 922, 930, 946, 938, 954]

const u128 = (buf, offset) => u64(buf, offset) + (u64(buf, offset + 8) << 64n)
const add = (map, key, raw) => map.set(key, (map.get(key) || 0n) + raw)

// Collateral amounts as stored in a loan: SOL, ETH, BTC, SRM, RAY, FTT, mSOL (token ids 0-6), then 8 (token id, amount).
const collateralAt = (buf, offset, into) => {
  for (let id = 0; id < 7; id++) add(into, id, u64(buf, offset + 8 * id))
  for (let j = 0; j < 8; j++) add(into, Number(u64(buf, offset + 56 + 16 * j)), u64(buf, offset + 64 + 16 * j))
}

const scan = async (log) => {
  // Borrowing vaults: fees vault 144, collateral vaults 216 + 32i and their mints 16216 + 32i (by token id), liquidation
  // reward vaults 32216 + 32i and mints 33240 + 32i (by stability pool token), the pool's USDH vault 34264.
  const [vaultsAcc, poolAcc, stakingAcc] = await accounts([BORROWING_VAULTS, STABILITY_POOL, STAKING_POOL])
  const v = vaultsAcc.data
  const collateralVaults = new Map()
  for (let id = 0; id < 500; id++) {
    const vault = pk(v, 216 + 32 * id)
    if (vault !== EMPTY) collateralVaults.set(id, { vault, mint: pk(v, 16216 + 32 * id) })
  }
  const rewardVaults = Array.from({ length: STABILITY_TOKENS }, (_, k) => ({ vault: pk(v, 32216 + 32 * k), mint: pk(v, 33240 + 32 * k) }))
  const feesVault = pk(v, 144)
  const poolVault = pk(v, 34264)

  // Markets: collateral rewards per staked unit 8872 + 16i (u128, by token id 0-6), USDH debt per staked unit 9240.
  const markets = new Map((await programAccounts(PROGRAM, [memcmp(0, discriminator('BorrowingMarketState'))], { offset: 0, length: 9256 }))
    .map((m) => [m.pubkey, m.data]))

  // Loans: status 9 (1 = open loan), owner 50..82, market 82..114, idle collateral 146, collateral in the loan 330,
  // USDH borrowed 514, stake 522, its collateral rewards per staked unit 530 + 16i, its USDH debt per staked unit 898.
  // Loans of markets since closed are left out: nothing can pay them.
  const loans = []
  for (const u of await scanProgram(PROGRAM, [memcmp(0, discriminator('UserMetadata'))], { offset: 0, length: 914 })) {
    const d = u.data
    const market = markets.get(pk(d, 82))
    if (!market) continue
    const coll = new Map()
    collateralAt(d, 146, coll)
    collateralAt(d, 330, coll)
    let debt = u64(d, 514)
    if (d[9] === 1) {
      const stake = u64(d, 522)
      for (let id = 0; id < 7; id++) add(coll, id, (u128(market, 8872 + 16 * id) - u128(d, 530 + 16 * id)) * stake / PRECISION)
      debt += (u128(market, 9240) - u128(d, 898)) * stake / PRECISION
    }
    loans.push({ owner: pk(d, 50), coll, debt })
  }

  // Stability pool: sums per epoch and scale 40, current epoch 905, scale 913, product 921. Providers: owner 41..73,
  // USDH put in 81, snapshot of the sums 89 + 16k, of the product 473, scale 489, epoch 497, enabled 505.
  // Paid out as Liquity's stability pool does; checked against simulated HarvestLiquidationGains and StabilityWithdraw.
  const p = poolAcc.data
  const epochNow = u64(p, 905)
  const scaleNow = u64(p, 913)
  const product = u128(p, 921)
  const [sumsAcc] = await accounts([pk(p, 40)])
  const at = (i) => u128(sumsAcc.data, 8 + 16 * i)
  const sums = []
  let cursor = 1
  for (let e = 0, epochs = Number(at(1)); e < epochs; e++) {
    cursor += 1
    const scales = []
    for (let s = 0, n = Number(at(cursor)); s < n; s++) {
      scales.push(Array.from({ length: STABILITY_TOKENS }, (_, k) => at(cursor + 1 + k)))
      cursor += 24
    }
    sums.push(scales)
  }
  const sumAt = (epoch, scale) => (sums[epoch] && sums[epoch][scale]) || Array(STABILITY_TOKENS).fill(0n)
  // Only the main pool's providers (pool at 9): 18 others sit in a second pool, whose sums are not these.
  const providers = (await scanProgram(PROGRAM, [memcmp(0, discriminator('StabilityProviderState')), memcmp(9, STABILITY_POOL)], { offset: 0, length: 962 })).map((s) => {
    const d = s.data
    const deposit = u64(d, 81)
    const snapProduct = u128(d, 473)
    const scale = u64(d, 489)
    const epoch = u64(d, 497)
    const gains = PENDING_AT.map((o) => u64(d, o))
    if (deposit > 0n && snapProduct > 0n) {
      const first = sumAt(Number(epoch), Number(scale))
      const second = sumAt(Number(epoch), Number(scale) + 1)
      for (let k = 0; k < STABILITY_TOKENS; k++) gains[k] += (first[k] - u128(d, 89 + 16 * k) + second[k] / SCALE) * deposit / snapProduct / PRECISION
    }
    const live = deposit > 0n && d[505] && epoch >= epochNow
    const usdh = !live ? 0n : scale === scaleNow ? deposit * product / snapProduct : deposit * product / (snapProduct / SCALE)
    return { owner: pk(d, 41), gains, usdh }
  })

  // HBB staking: USDH earned per staked HBB 97 (pool); stakers' owner 49..81, HBB staked 81, rewards already counted 89.
  const perStake = u128(stakingAcc.data, 97)
  const stakers = (await scanProgram(PROGRAM, [memcmp(0, discriminator('UserStakingState'))], { offset: 0, length: 105 }))
    .map((s) => ({ owner: pk(s.data, 49), usdh: (u64(s.data, 81) * perStake - u128(s.data, 89)) / PRECISION }))
    .filter((s) => s.usdh > 0n)

  // What each vault holds against all it owes, so a vault that is short is only counted in part.
  const owed = new Map()
  for (const l of loans) for (const [id, raw] of l.coll) add(owed, `c${ id }`, raw)
  for (const s of providers) {
    s.gains.forEach((raw, k) => add(owed, `r${ k }`, raw))
    add(owed, 'pool', s.usdh)
  }
  for (const s of stakers) add(owed, 'fees', s.usdh)
  const vaultOf = new Map([...[...collateralVaults].map(([id, c]) => [`c${ id }`, c.vault]), ...rewardVaults.map((r, k) => [`r${ k }`, r.vault]), ['pool', poolVault], ['fees', feesVault]])
  const keys = [...vaultOf.keys()]
  const held = await accounts(keys.map((k) => vaultOf.get(k)))
  const share = new Map(keys.map((k, i) => {
    const has = held[i] && held[i].data.length >= 72 ? Number(u64(held[i].data, 64)) : 0
    return [k, owed.get(k) ? Math.min(1, has / Number(owed.get(k))) : 0]
  }))

  const mints = [...new Set([...[...collateralVaults.values()].map((c) => c.mint), ...rewardVaults.map((r) => r.mint), USDH])].filter((m) => m !== EMPTY)
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  // USDH has no token metadata, so its symbol would show as a shortened mint; this is the real USDH mint.
  const name = (mint) => (mint === USDH ? 'USDH' : sym[mint])
  const amountOf = (mint, raw) => Number(raw) / 10 ** dec[mint]
  const usdhPrice = price[USDH] || 0

  const byKey = new Map()
  const put = (owner, position, mint, raw, backedShare, note = '') => {
    if (raw <= 0n || !isWallet(owner) || dec[mint] == null || !price[mint]) return
    const k = `${ owner } ${ position } ${ mint }`
    const e = byKey.get(k) || { owner, position, mint, amount: 0, value: 0, backed: 0, note }
    const amount = amountOf(mint, raw)
    e.amount += amount
    e.value += amount * price[mint]
    e.backed += amount * price[mint] * backedShare
    byKey.set(k, e)
  }

  // A loan's collateral comes back once the USDH borrowed is paid, so only what it is worth above that is counted.
  let idle = 0
  for (const l of loans) {
    const parts = [...l.coll].filter(([id, raw]) => raw > 0n && collateralVaults.has(id))
    const worth = parts.reduce((s, [id, raw]) => s + amountOf(collateralVaults.get(id).mint, raw) * (price[collateralVaults.get(id).mint] || 0), 0)
    const debt = Number(l.debt) / 1e6
    const keep = worth > 0 ? Math.max(0, worth - debt * usdhPrice) / worth : 0
    if (!l.debt) idle += worth
    for (const [id, raw] of parts) {
      const mint = collateralVaults.get(id).mint
      const position = l.debt ? 'Loan collateral' : 'Collateral (no loan)'
      put(l.owner, position, mint, raw, keep * share.get(`c${ id }`), l.debt ? `Pay back the ${ debt.toFixed(2) } USDH borrowed first` : '')
    }
  }
  for (const s of providers) {
    put(s.owner, 'USDH in the stability pool', USDH, s.usdh, share.get('pool'))
    s.gains.forEach((raw, k) => {
      if (k !== HBB) put(s.owner, 'Stability pool gains from liquidations', rewardVaults[k].mint, raw, share.get(`r${ k }`))
    })
  }
  for (const s of stakers) put(s.owner, 'HBB staking rewards', USDH, s.usdh, share.get('fees'))
  log(`${ loans.length.toLocaleString() } loans (collateral with no loan worth $${ Math.round(idle).toLocaleString() }), ${ providers.length.toLocaleString() } stability pool providers, ${ stakers.length.toLocaleString() } HBB stakers with USDH rewards`)

  // USDH is swapped 1:1 into USDC by Hubble itself (less 0.5%), so its thin market is no limit: no mint for it.
  return [...byKey.values()].map((e) => row(e.owner, 'hubble', e.position, name(e.mint), e.amount, e.value, e.note, e.backed, e.mint === USDH ? null : e.mint))
}

module.exports = { key: 'hubble', scan }
