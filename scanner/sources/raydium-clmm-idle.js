// Raydium concentrated liquidity (CLMM) positions with money still in them that nobody has touched for a year.
// Removing the liquidity ("decrease_liquidity_v2", signed by whoever holds the position NFT) pays out the position's
// share of the pool's two tokens plus the trading fees it earned since it was last touched. Counted: positions worth $1
// or more whose NFT a wallet holds, not updated (each keeps the epoch of its last update) and with no transaction for
// a year, in pools that allow removing liquidity. Rewards some pools pay are not counted. Positions with no liquidity and nothing owed are raydium-clmm-rent's, and locked ones
// ("Burn & Earn", whose NFT the lock program holds) raydium-locked-fees'. The transaction lookups take a while and are
// saved as they go, in the system's temp folder, so a rerun the same day picks up where it stopped.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { PublicKey } = require('@solana/web3.js')
const { scanProgram, rpc, pool, accountsMany, memcmp, pk, u64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols } = require('../lib/prices')
const { isWallet, row, plural } = require('../lib/rows')

const PROGRAM = new PublicKey('CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK')
const IDLE_DAYS = 365
// An epoch is 432,000 slots, a bit over 2 days: 183 epochs are at least a year.
const IDLE_EPOCHS = 183
const MASS_SHARE = 0.02
const MIN_USD = 1
const TICKS_PER_ARRAY = 60
const TICK_ARRAY_SIZE = 10240
// Pool status bit 1 set: removing liquidity is switched off.
const NO_DECREASE = 2
const Q128 = 1n << 128n
const U64 = 1n << 64n
const CACHE = path.join(os.tmpdir(), `raydium-clmm-idle-${ new Date().toISOString().slice(0, 10) }`)
const ATA = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const ataOf = (owner, mint, program) => PublicKey.findProgramAddressSync([new PublicKey(owner).toBuffer(), new PublicKey(program).toBuffer(), new PublicKey(mint).toBuffer()], ATA)[0].toBase58()
const dayOf = (t) => Math.floor(t / 86400)
const u128 = (buf, offset) => u64(buf, offset) + (u64(buf, offset + 8) << 64n)
const wrap = (x) => ((x % Q128) + Q128) % Q128
const sqrtAt = (tick) => Math.pow(1.0001, tick / 2)

// The latest `limit` signatures of each address, kept in the cache folder as they come in. 4 lookups at a time.
const signatures = async (addresses, limit, log) => {
  fs.mkdirSync(CACHE, { recursive: true })
  const file = path.join(CACHE, 'signatures.jsonl')
  const known = new Map(fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
  const todo = addresses.filter((a) => !known.has(a))
  let done = 0
  await pool(todo, 4, async (a) => {
    const sigs = await rpc('getSignaturesForAddress', [a, { limit }]).then((s) => s.map((x) => [x.signature, x.blockTime || 0]), () => null)
    if (sigs) fs.appendFileSync(file, JSON.stringify([a, sigs]) + '\n')
    known.set(a, sigs)
    if (++done % 5000 === 0) log(`transactions: ${ done.toLocaleString() } of ${ todo.length.toLocaleString() } positions`)
  })
  return addresses.map((a) => known.get(a))
}

// When each address's owner last used it: the time of its latest transaction, skipping days of mass calls. A day on
// which more than 2% of the addresses had their latest transaction is checked on a few of those transactions; if
// none was signed by the account's owner, it was someone else (a bot, or the protocol's own crank) touching every
// account, and that day is skipped. 0 if an account only ever had such transactions, null when unknown (all `limit`
// on such days, or the lookup failed).
const lastReal = async (addresses, limit, ownerOf, log) => {
  const sigs = await signatures(addresses, limit, log)
  const byDay = new Map()
  addresses.forEach((a, i) => {
    const s = sigs[i] && sigs[i][0]
    if (!s) return
    const day = dayOf(s[1])
    if (!byDay.has(day)) byDay.set(day, [])
    byDay.get(day).push([a, s[0]])
  })
  const today = dayOf(Date.now() / 1000)
  const mass = new Set()
  for (const [day, list] of byDay) {
    if (day >= today - 7 || day <= today - IDLE_DAYS || list.length <= addresses.length * MASS_SHARE) continue
    // A lookup that fails counts as signed by the owner, so the day is not skipped.
    const byOwner = await pool(list.slice(0, 5), 4, ([a, signature]) => Promise.all([rpc('getTransaction', [signature, { maxSupportedTransactionVersion: 0 }]), ownerOf(a)])
      .then(([tx, owner]) => tx.transaction.message.accountKeys.slice(0, tx.transaction.message.header.numRequiredSignatures).includes(owner), () => true))
    if (!byOwner.some(Boolean)) mass.add(day)
  }
  const last = new Map(addresses.map((a, i) => {
    const s = sigs[i]
    const real = s && s.find((x) => !mass.has(dayOf(x[1])))
    return [a, !s ? null : real ? real[1] : s.length < limit ? 0 : null]
  }))
  return { last, mass }
}

// Who holds each position NFT. Helius's asset API (1,000 a call) names a likely owner, checked against the token
// account the NFT would sit in for them (the associated one: owner at 32..64, amount at 64..72); where that does not
// hold it, the token account that does (getTokenLargestAccounts). NFTs with nothing minted (burned) have no holder:
// their positions can never be emptied. The asset API still names an owner for some of those.
const holders = async (mints) => {
  const named = new Map()
  for (let i = 0; i < mints.length; i += 1000) {
    const assets = await rpc('getAssetBatch', { ids: mints.slice(i, i + 1000) }).catch(() => [])
    for (const a of assets || []) if (a && a.ownership && a.ownership.owner) named.set(a.id, a.ownership.owner)
  }
  const mintAccounts = await accountsMany(mints, 4)
  const live = mints.filter((m, i) => mintAccounts[i] && mintAccounts[i].data.length >= 44 && u64(mintAccounts[i].data, 36) === 1n)
  const programOf = new Map(mints.map((m, i) => [m, mintAccounts[i] && mintAccounts[i].owner]))
  const holderOf = (a) => (a && a.data.length >= 72 && u64(a.data, 64) === 1n ? pk(a.data, 32) : null)
  const guess = live.filter((m) => named.has(m))
  const atas = await accountsMany(guess.map((m) => ataOf(named.get(m), m, programOf.get(m))), 4)
  const holder = new Map()
  guess.forEach((m, i) => { if (holderOf(atas[i]) === named.get(m)) holder.set(m, named.get(m)) })
  const unknown = live.filter((m) => !holder.has(m))
  const held = await pool(unknown, 4, (m) => rpc('getTokenLargestAccounts', [m]).then((r) => (r.value.find((a) => a.amount === '1') || {}).address, () => null))
  const heldAccounts = await accountsMany(held.filter(Boolean), 4)
  let k = 0
  unknown.forEach((m, i) => {
    if (!held[i]) return
    const owner = holderOf(heldAccounts[k++])
    if (owner) holder.set(m, owner)
  })
  return holder
}

// Jupiter prices for the tokens that matter. Asking about every token in these pools (tens of thousands, nearly all
// dead) would take hours, so first those in 3 or more pools (SOL, USDC and the like), then the other token of
// positions whose priced side is worth 25 cents or more. A position wholly in a token outside both is left out.
const valuer = async (pools, positions) => {
  const count = new Map()
  for (const w of pools.values()) for (const m of w.mints) count.set(m, (count.get(m) || 0) + 1)
  const base = [...count].filter(([, n]) => n >= 3).map(([m]) => m)
  const [price, dec] = await Promise.all([prices(base), decimals(base)])
  const usdOf = (m, raw) => (price[m] && dec[m] != null ? raw / 10 ** dec[m] * price[m] : 0)
  const worth = (p) => p.mints.reduce((s, m, j) => s + usdOf(m, p.amounts[j]), 0)
  const others = [...new Set(positions.filter((p) => worth(p) >= 0.25).flatMap((p) => p.mints))].filter((m) => !(m in price))
  const [more, moreDec] = await Promise.all([prices(others), decimals(others)])
  Object.assign(price, more)
  Object.assign(dec, moreDec)
  return { price, dec, worth }
}

// Tick arrays: 60 ticks each, at PDA ['tick_array', pool, first tick (i32, big-endian)].
const tickArrayKey = (poolId, start) => {
  const b = Buffer.alloc(4)
  b.writeInt32BE(start)
  return PublicKey.findProgramAddressSync([Buffer.from('tick_array'), new PublicKey(poolId).toBuffer(), b], PROGRAM)[0].toBase58()
}
const startOf = (tick, spacing) => Math.floor(tick / (spacing * TICKS_PER_ARRAY)) * spacing * TICKS_PER_ARRAY

// TickArrayState (10,240 bytes): first tick 40, ticks of 168 bytes from 44, liquidity gross at +20, fee growth outside
// the tick at +36 and +52.
const feeOutside = (a, tick, spacing) => {
  if (!a || a.data.length !== TICK_ARRAY_SIZE) return null
  const o = 44 + ((tick - a.data.readInt32LE(40)) / spacing) * 168
  return u128(a.data, o + 20) ? [u128(a.data, o + 36), u128(a.data, o + 52)] : null
}

const scan = async (log) => {
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  const { epoch } = await rpc('getEpochInfo', [])
  // PersonalPositionState, sliced from 9: NFT mint 0..32, pool 32..64, ticks 64..72, liquidity 72..88, fee growth
  // inside at the last update 88..120, fees owed then 120..136, the epoch of the last update 208..216.
  const positions = []
  let seen = 0
  let recent = 0
  await scanProgram(PROGRAM.toBase58(), [memcmp(0, discriminator('PersonalPositionState'))], { offset: 9, length: 216 }, (page) => {
    for (const a of page) {
      const d = a.data
      seen++
      const liquidity = u128(d, 72)
      const owed = [u64(d, 120), u64(d, 128)]
      if (!liquidity && !owed[0] && !owed[1]) continue
      if (Number(u64(d, 208)) >= epoch - IDLE_EPOCHS) {
        recent++
        continue
      }
      positions.push({ pubkey: a.pubkey, poolId: pk(d, 32), mint: pk(d, 0), liquidity, ticks: [d.readInt32LE(64), d.readInt32LE(68)], checkpoints: [u128(d, 88), u128(d, 104)], owed })
    }
  })
  log(`${ seen.toLocaleString() } positions; ${ positions.length.toLocaleString() } with liquidity or fees owed and not updated for a year (${ recent.toLocaleString() } were)`)

  // PoolState: mints 73 and 105, tick spacing 235, sqrt price 253 (x 2^64), current tick 269, fee growth global 277
  // and 293, status bits 389.
  const poolIds = [...new Set(positions.map((p) => p.poolId))]
  const poolAccounts = await accountsMany(poolIds, 4)
  const pools = new Map()
  poolIds.forEach((id, i) => {
    const d = poolAccounts[i] && poolAccounts[i].data
    if (d && d.length >= 390 && !(d[389] & NO_DECREASE)) pools.set(id, { spacing: d.readUInt16LE(235), sqrtPrice: Number(u128(d, 253)) / 2 ** 64, tick: d.readInt32LE(269), mints: [pk(d, 73), pk(d, 105)], global: [u128(d, 277), u128(d, 293)] })
  })

  // What removing the liquidity pays out, by the usual concentrated liquidity sums, and the fees owed so far.
  const located = positions.flatMap((p) => {
    const w = pools.get(p.poolId)
    if (!w) return []
    const L = Number(p.liquidity)
    const [a, b] = [sqrtAt(p.ticks[0]), sqrtAt(p.ticks[1])]
    const liquid = w.tick < p.ticks[0] ? [L * (1 / a - 1 / b), 0] : w.tick >= p.ticks[1] ? [0, L * (b - a)] : [L * (1 / w.sqrtPrice - 1 / b), L * (w.sqrtPrice - a)]
    return [{ ...p, mints: w.mints, liquid: liquid.map(Math.floor), amounts: [Math.floor(liquid[0]) + Number(p.owed[0]), Math.floor(liquid[1]) + Number(p.owed[1])] }]
  })
  const { price, dec, worth } = await valuer(pools, located)
  const priced = located.filter((p) => p.mints.some((m) => price[m]))
  const mints = [...new Set(priced.flatMap((p) => p.mints))].filter((m) => price[m])

  // Fees earned since each position was last touched: its liquidity times the growth of fees per unit of liquidity
  // inside its range since then; a sum too big for 64 bits counts as nothing, as the program does. Only looked up for
  // positions that could be worth a dollar with them (a tenth of that without), as each needs its two tick arrays
  // (10 KB each).
  const feeable = priced.filter((p) => p.liquidity && worth(p) >= MIN_USD / 10)
  const keys = new Set()
  for (const p of feeable) {
    const spacing = pools.get(p.poolId).spacing
    p.arrays = p.ticks.map((t) => tickArrayKey(p.poolId, startOf(t, spacing)))
    p.arrays.forEach((k) => keys.add(k))
  }
  const arrayList = [...keys]
  const arrayAccounts = await accountsMany(arrayList, 4)
  const arrays = new Map(arrayList.map((k, i) => [k, arrayAccounts[i]]))
  log(`${ priced.length.toLocaleString() } in pools with a priced token, ${ feeable.length.toLocaleString() } worth a dime or more; ${ arrayList.length.toLocaleString() } tick arrays for their fees`)
  for (const p of feeable) {
    const w = pools.get(p.poolId)
    const lower = feeOutside(arrays.get(p.arrays[0]), p.ticks[0], w.spacing)
    const upper = feeOutside(arrays.get(p.arrays[1]), p.ticks[1], w.spacing)
    if (!lower || !upper) continue
    p.fees = [0, 1].map((j) => {
      const g = w.global[j]
      const below = w.tick >= p.ticks[0] ? lower[j] : g - lower[j]
      const above = w.tick < p.ticks[1] ? upper[j] : g - upper[j]
      const delta = (p.liquidity * wrap(wrap(g - below - above) - p.checkpoints[j])) >> 64n
      return p.owed[j] + (delta < U64 ? delta : 0n)
    })
    p.amounts = [0, 1].map((j) => p.liquid[j] + Number(p.fees[j]))
  }
  const valued = priced.filter((p) => worth(p) >= MIN_USD)
  log(`${ valued.length.toLocaleString() } worth $1 or more; looking up who holds them`)

  // Only positions whose NFT a wallet holds are looked up.
  const holder = await holders([...new Set(valued.map((p) => p.mint))])
  const owned = valued.map((p) => ({ ...p, owner: holder.get(p.mint) })).filter((p) => p.owner && isWallet(p.owner))
  const ownerOf = new Map(owned.map((p) => [p.pubkey, p.owner]))
  const { last, mass } = await lastReal(owned.map((p) => p.pubkey), 3, async (a) => ownerOf.get(a), log)
  log(`ignoring mass-call days: ${ [...mass].map((d) => new Date(d * 86400e3).toISOString().slice(0, 10)).join(', ') || 'none' }`)
  const idle = owned.filter((p) => last.get(p.pubkey) !== null && last.get(p.pubkey) < cutoff)
  log(`${ owned.length.toLocaleString() } with the NFT held by a wallet, ${ idle.length.toLocaleString() } of those idle for a year`)
  fs.mkdirSync(CACHE, { recursive: true })
  fs.writeFileSync(path.join(CACHE, 'idle.json'), JSON.stringify(idle.map((p) => ({ pubkey: p.pubkey, owner: p.owner, mint: p.mint, poolId: p.poolId, mints: p.mints, amounts: p.amounts, usd: worth(p) }))))

  // One row per wallet and token.
  const sym = await symbols(mints)
  const byKey = new Map()
  for (const p of idle) {
    p.mints.forEach((m, j) => {
      if (!price[m] || dec[m] == null || !p.amounts[j]) return
      const k = `${ p.owner } ${ m }`
      const e = byKey.get(k) || { owner: p.owner, mint: m, amount: 0, positions: new Set() }
      e.amount += p.amounts[j] / 10 ** dec[m]
      e.positions.add(p.pubkey)
      byKey.set(k, e)
    })
  }
  log(`${ new Set(idle.map((p) => p.owner)).size.toLocaleString() } wallets`)
  return [...byKey.values()].map((e) => row(e.owner, 'raydium-clmm-idle', `Liquidity and fees in ${ plural(e.positions.size, 'Raydium CLMM position', 'Raydium CLMM positions') } untouched for a year`,
    sym[e.mint], e.amount, e.amount * price[e.mint], 'Liquidity and fees in Raydium concentrated liquidity positions this wallet has not touched for a year. Removing the liquidity pays them out.',
    e.amount * price[e.mint], e.mint))
}

module.exports = { key: 'raydium-clmm-idle', scan }
