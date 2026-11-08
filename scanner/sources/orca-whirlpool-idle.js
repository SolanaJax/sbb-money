// Orca Whirlpool liquidity positions with money still in them that nobody has touched for a year. Removing the liquidity
// ("decrease_liquidity") and collecting the fees ("collect_fees"), signed by whoever holds the position NFT, pays out
// the position's share of the pool's two tokens plus the trading fees it earned since it was last touched. Counted:
// positions worth $1 or more whose NFT a wallet holds, with no transaction for a year; locked positions (Orca's
// "lock_position") only for their fees, as their liquidity cannot come out. Rewards some pools pay are not counted.
// Positions with no liquidity and nothing owed are orca-whirlpool-rent's. The transaction lookups take a while and are
// saved as they go, in the system's temp folder, so a rerun the same day picks up where it stopped.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { PublicKey } = require('@solana/web3.js')
const { scanProgram, rpc, pool, accountsMany, memcmp, pk, u64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols } = require('../lib/prices')
const { isWallet, row, plural } = require('../lib/rows')

const PROGRAM = new PublicKey('whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc')
const IDLE_DAYS = 365
const MASS_SHARE = 0.02
const MIN_USD = 1
const TICKS_PER_ARRAY = 88
const Q128 = 1n << 128n
const U64 = 1n << 64n
const CACHE = path.join(os.tmpdir(), `orca-whirlpool-idle-${ new Date().toISOString().slice(0, 10) }`)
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

// Jupiter prices for the tokens that matter. Asking about every token in these pools (76,000, nearly all dead) would
// take hours, so first those in 3 or more pools (USDC, SOL and the like), then the other token of positions whose
// priced side is worth 25 cents or more. A position wholly in a token outside both is left out.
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

const tickArrayKey = (whirlpool, start) => PublicKey.findProgramAddressSync([Buffer.from('tick_array'), new PublicKey(whirlpool).toBuffer(), Buffer.from(String(start))], PROGRAM)[0].toBase58()
const startOf = (tick, spacing) => Math.floor(tick / (spacing * TICKS_PER_ARRAY)) * spacing * TICKS_PER_ARRAY

// Fee growth outside a tick, from its tick array: fixed arrays (9,988 bytes) keep 88 ticks of 113 bytes from 12;
// dynamic ones keep a bitmap of initialized ticks at 44 and, from 60, a 1-byte tag per tick followed by 112 bytes of
// data when initialized. Either way the fee growths outside are at +33 and +49 from the tick's first byte.
const feeOutside = (a, tick, spacing) => {
  if (!a) return null
  const i = (tick - a.data.readInt32LE(8)) / spacing
  let o = 12 + i * 113
  if (a.data.length !== 9988) {
    const bitmap = u128(a.data, 44)
    o = 60
    for (let j = 0; j < i; j++) o += (bitmap >> BigInt(j)) & 1n ? 113 : 1
  }
  return a.data[o] ? [u128(a.data, o + 33), u128(a.data, o + 49)] : null
}

const scan = async (log) => {
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  // Position, sliced from 8: whirlpool 0..32, NFT mint 32..64, liquidity 64..80, ticks 80..88, fee growth checkpoints
  // 88..104 and 112..128, fees owed 104..112 and 128..136.
  const positions = []
  let seen = 0
  await scanProgram(PROGRAM.toBase58(), [memcmp(0, discriminator('Position')), { dataSize: 216 }], { offset: 8, length: 136 }, (page) => {
    for (const a of page) {
      const d = a.data
      seen++
      const liquidity = u128(d, 64)
      const owed = [u64(d, 104), u64(d, 128)]
      if (!liquidity && !owed[0] && !owed[1]) continue
      positions.push({ pubkey: a.pubkey, whirlpool: pk(d, 0), mint: pk(d, 32), liquidity, ticks: [d.readInt32LE(80), d.readInt32LE(84)], checkpoints: [u128(d, 88), u128(d, 112)], owed })
    }
  })
  log(`${ seen.toLocaleString() } positions, ${ positions.length.toLocaleString() } with liquidity or fees owed`)

  // Whirlpool: tick spacing 41, sqrt price 65 (x 2^64), current tick 81, mints 101 and 181, fee growth global 165
  // and 245.
  const poolIds = [...new Set(positions.map((p) => p.whirlpool))]
  const poolAccounts = await accountsMany(poolIds, 4)
  const pools = new Map()
  poolIds.forEach((id, i) => {
    const d = poolAccounts[i] && poolAccounts[i].data
    if (d && d.length >= 653) pools.set(id, { spacing: d.readUInt16LE(41), sqrtPrice: Number(u128(d, 65)) / 2 ** 64, tick: d.readInt32LE(81), mints: [pk(d, 101), pk(d, 181)], global: [u128(d, 165), u128(d, 245)] })
  })

  // What removing the liquidity pays out, by the usual concentrated liquidity sums, and the fees owed so far.
  const located = positions.flatMap((p) => {
    const w = pools.get(p.whirlpool)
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
  // (about 10 KB each).
  const feeable = priced.filter((p) => p.liquidity && worth(p) >= MIN_USD / 10)
  const keys = new Set()
  for (const p of feeable) {
    const spacing = pools.get(p.whirlpool).spacing
    p.arrays = p.ticks.map((t) => tickArrayKey(p.whirlpool, startOf(t, spacing)))
    p.arrays.forEach((k) => keys.add(k))
  }
  const arrayList = [...keys]
  const arrayAccounts = await accountsMany(arrayList, 4)
  const arrays = new Map(arrayList.map((k, i) => [k, arrayAccounts[i]]))
  log(`${ priced.length.toLocaleString() } in pools with a priced token, ${ feeable.length.toLocaleString() } worth a dime or more; ${ arrayList.length.toLocaleString() } tick arrays for their fees`)
  for (const p of feeable) {
    const w = pools.get(p.whirlpool)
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

  // Locked positions (a lock config at PDA ['lock_config', position]) keep their liquidity; only their fees count.
  const worthy = priced.filter((p) => worth(p) >= MIN_USD)
  const lockKeys = worthy.map((p) => PublicKey.findProgramAddressSync([Buffer.from('lock_config'), new PublicKey(p.pubkey).toBuffer()], PROGRAM)[0].toBase58())
  const locks = await accountsMany(lockKeys, 4)
  worthy.forEach((p, i) => {
    if (!locks[i]) return
    p.locked = true
    p.amounts = (p.fees || p.owed).map(Number)
  })
  const valued = worthy.filter((p) => worth(p) >= MIN_USD)
  log(`${ valued.length.toLocaleString() } worth $1 or more (${ valued.filter((p) => p.locked).length.toLocaleString() } locked); looking up who holds them`)

  // Only positions whose NFT a wallet holds are looked up.
  const holder = await holders([...new Set(valued.map((p) => p.mint))])
  const owned = valued.map((p) => ({ ...p, owner: holder.get(p.mint) })).filter((p) => p.owner && isWallet(p.owner))
  const ownerOf = new Map(owned.map((p) => [p.pubkey, p.owner]))
  const { last, mass } = await lastReal(owned.map((p) => p.pubkey), 3, async (a) => ownerOf.get(a), log)
  log(`ignoring mass-call days: ${ [...mass].map((d) => new Date(d * 86400e3).toISOString().slice(0, 10)).join(', ') || 'none' }`)
  const idle = owned.filter((p) => last.get(p.pubkey) !== null && last.get(p.pubkey) < cutoff)
  log(`${ owned.length.toLocaleString() } with the NFT held by a wallet, ${ idle.length.toLocaleString() } of those idle for a year`)
  fs.mkdirSync(CACHE, { recursive: true })
  fs.writeFileSync(path.join(CACHE, 'idle.json'), JSON.stringify(idle.map((p) => ({ pubkey: p.pubkey, owner: p.owner, mint: p.mint, whirlpool: p.whirlpool, mints: p.mints, amounts: p.amounts, locked: !!p.locked, usd: worth(p) }))))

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
  return [...byKey.values()].map((e) => row(e.owner, 'orca-whirlpool-idle', `Liquidity and fees in ${ plural(e.positions.size, 'Orca position', 'Orca positions') } untouched for a year`,
    sym[e.mint], e.amount, e.amount * price[e.mint], 'Liquidity and fees in Orca positions this wallet has not touched for a year. Removing the liquidity pays them out.',
    e.amount * price[e.mint], e.mint))
}

module.exports = { key: 'orca-whirlpool-idle', scan }
