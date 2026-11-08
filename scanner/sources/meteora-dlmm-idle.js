// Meteora DLMM liquidity positions with money still in them that nobody has touched for a year. Removing the liquidity
// ("remove_liquidity_by_range2") and claiming the fees ("claim_fee2"), signed by the position's owner, pays out its
// share of each of its bins plus the trading fees it earned since it was last touched. Counted: positions worth $1 or
// more owned by a wallet, not updated and with no transaction for a year; locked positions only for their fees, as
// their liquidity cannot come out until the lock ends; fees of a position that names a fee owner go to that wallet.
// Rewards some pools pay are not counted. Positions with no liquidity are meteora-dlmm-rent's (fees still pending on
// those are left out). Meteora's own crank touched nearly every position on 2025-12-31 ("ResetPositionTombstoneFields"),
// which lastReal skips as a mass call. The transaction lookups take a while and are saved as they go, in the system's
// temp folder, so a rerun the same day picks up where it stopped.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { PublicKey } = require('@solana/web3.js')
const { scanProgram, rpc, pool, accountsMany, memcmp, pk, u64, i64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols } = require('../lib/prices')
const { isWallet, row, plural } = require('../lib/rows')

const PROGRAM = new PublicKey('LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo')
const IDLE_DAYS = 365
const MASS_SHARE = 0.02
const MIN_USD = 1
const BINS = 70
const SIZE = 8120
// Rent for a standard position (8,120 bytes): anything holding more is a wider one, its bins past 70 kept after 8,120.
const BASE_RENT = (SIZE + 128) * 6960
const NONE = '11111111111111111111111111111111'
const CACHE = path.join(os.tmpdir(), `meteora-dlmm-idle-${ new Date().toISOString().slice(0, 10) }`)
const dayOf = (t) => Math.floor(t / 86400)
const u128 = (buf, offset) => u64(buf, offset) + (u64(buf, offset + 8) << 64n)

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

// Slices of many accounts, 100 a call, 4 calls at a time.
const slices = async (keys, offset, length) => {
  const batches = []
  for (let i = 0; i < keys.length; i += 100) batches.push(keys.slice(i, i + 100))
  return (await pool(batches, 4, async (b) => {
    const r = await rpc('getMultipleAccounts', [b, { encoding: 'base64', dataSlice: { offset, length } }])
    return r.value.map((a) => (a ? Buffer.from(a.data[0], 'base64') : null))
  })).flat()
}

// Bin arrays hold 70 bins each, at PDA ['bin_array', pair, index (i64, little-endian)], index = floor(bin / 70).
const binArrayIndex = (bin) => Math.floor(bin / BINS)
const binArrayKey = (pair, index) => {
  const b = Buffer.alloc(8)
  b.writeBigInt64LE(BigInt(index))
  return PublicKey.findProgramAddressSync([Buffer.from('bin_array'), new PublicKey(pair).toBuffer(), b], PROGRAM)[0].toBase58()
}

const scan = async (log) => {
  const now = Date.now() / 1000
  const cutoff = now - IDLE_DAYS * 86400
  const slot = await rpc('getSlot', [])
  // PositionV2, sliced from 8: pair 0..32, owner 32..64, liquidity shares of the first 70 bins 64..1184 (u128 each).
  const positions = []
  let seen = 0
  await scanProgram(PROGRAM.toBase58(), [memcmp(0, discriminator('PositionV2'))], { offset: 8, length: 1184 }, (page) => {
    for (const a of page) {
      seen++
      const owner = pk(a.data, 32)
      const shares = a.data.subarray(64)
      if (!isWallet(owner) || (shares.every((b) => b === 0) && a.lamports <= BASE_RENT)) continue
      positions.push({ pubkey: a.pubkey, pair: pk(a.data, 0), owner, shares: Buffer.from(shares), wide: a.lamports > BASE_RENT })
    }
  })
  // From 7912: bin range 0..8, last update 8..16, lock release point 80..88 (a slot or a time, as the pair counts), and
  // 89..121 the fee owner: where set, the fees are paid to it instead of the owner.
  const tails = await slices(positions.map((p) => p.pubkey), 7912, 121)
  const stale = positions.filter((p, i) => {
    const t = tails[i]
    if (!t) return false
    p.bins = [t.readInt32LE(0), t.readInt32LE(4)]
    p.lockedUntil = Number(u64(t, 80))
    p.feeOwner = pk(t, 89) === NONE ? p.owner : pk(t, 89)
    return Number(i64(t, 8)) < cutoff
  })
  // Wider positions: their bins past 70 (112 bytes each from 8,120: share 0..16, fees as in the base +64..+112).
  const wide = stale.filter((p) => p.bins[1] - p.bins[0] + 1 > BINS)
  const wideAccounts = await accountsMany(wide.map((p) => p.pubkey), 4)
  wide.forEach((p, i) => { p.full = wideAccounts[i] && wideAccounts[i].data })
  log(`${ seen.toLocaleString() } positions, ${ positions.length.toLocaleString() } with liquidity owned by a wallet, ${ stale.length.toLocaleString() } of those not updated for a year (${ wide.length.toLocaleString() } wider than 70 bins)`)

  // LbPair: activation type 86 (0 slots, 1 seconds), mints 88 and 120.
  const pairIds = [...new Set(stale.map((p) => p.pair))]
  const pairAccounts = await accountsMany(pairIds, 4)
  const pairs = new Map()
  pairIds.forEach((id, i) => {
    const d = pairAccounts[i] && pairAccounts[i].data
    if (d && d.length >= 152) pairs.set(id, { bySlot: d[86] === 0, mints: [pk(d, 88), pk(d, 120)] })
  })
  // Jupiter prices for the tokens that matter. Asking about every token in these pairs (tens of thousands, nearly all
  // dead) would take hours, so first those in 3 or more pairs (SOL, USDC and the like), then the other token of
  // positions whose priced side is worth 25 cents or more. A position wholly in a token outside both is left out.
  const count = new Map()
  for (const w of pairs.values()) for (const m of w.mints) count.set(m, (count.get(m) || 0) + 1)
  const base = [...count].filter(([, n]) => n >= 3).map(([m]) => m)
  const [price, dec] = await Promise.all([prices(base), decimals(base)])
  const usdOf = (m, raw) => (price[m] && dec[m] != null ? raw / 10 ** dec[m] * price[m] : 0)
  const worth = (p) => p.mints.reduce((s, m, j) => s + usdOf(m, p.amounts[j]), 0)
  const shareOf = (p, k) => (k < BINS ? u128(p.shares, k * 16) : p.full && p.full.length >= SIZE + (k - BINS + 1) * 112 ? u128(p.full, SIZE + (k - BINS) * 112) : 0n)

  const located = stale.filter((p) => pairs.has(p.pair) && pairs.get(p.pair).mints.some((m) => price[m]))
  const keys = new Set()
  for (const p of located) {
    p.mints = pairs.get(p.pair).mints
    p.arrays = []
    for (let i = binArrayIndex(p.bins[0]); i <= binArrayIndex(p.bins[1]); i++) p.arrays.push(binArrayKey(p.pair, i))
    p.arrays.forEach((k) => keys.add(k))
  }
  const arrayList = [...keys]
  const arrayAccounts = await accountsMany(arrayList, 4)
  const arrays = new Map(arrayList.map((k, i) => [k, arrayAccounts[i] && arrayAccounts[i].data]))
  // BinArray: index 8, bins of 144 bytes from 56: amounts 0 and 8, liquidity supply 32 (u128), fees per share 80 and
  // 96 (u128, x 2^64). A position's share of a bin pays out share x amount / supply of each token.
  const binOf = (p, id) => {
    const d = arrays.get(p.arrays[binArrayIndex(id) - binArrayIndex(p.bins[0])])
    if (!d) return null
    const o = 56 + (id - binArrayIndex(id) * BINS) * 144
    return { amounts: [u64(d, o), u64(d, o + 8)], supply: u128(d, o + 32), feePerShare: [u128(d, o + 80), u128(d, o + 96)] }
  }
  for (const p of located) {
    p.liquid = [0n, 0n]
    for (let id = p.bins[0]; id <= p.bins[1]; id++) {
      const share = shareOf(p, id - p.bins[0])
      const bin = share && binOf(p, id)
      if (!bin || !bin.supply) continue
      p.liquid = p.liquid.map((x, j) => x + share * bin.amounts[j] / bin.supply)
    }
    p.amounts = p.liquid.map(Number)
  }
  const others = [...new Set(located.filter((p) => worth(p) >= 0.25).flatMap((p) => p.mints))].filter((m) => !(m in price))
  const [more, moreDec] = await Promise.all([prices(others), decimals(others)])
  Object.assign(price, more)
  Object.assign(dec, moreDec)
  const priced = located.filter((p) => p.mints.some((m) => price[m]))
  const mints = [...new Set(priced.flatMap((p) => p.mints))].filter((m) => price[m])
  log(`${ priced.length.toLocaleString() } in pairs with a priced token; ${ arrayList.length.toLocaleString() } bin arrays`)

  // Fees earned: what was pending at the last update, plus (share >> 64) x (fees per share now - then) >> 64 in each
  // bin. Fee infos are 48 bytes a bin from 4552 (wider bins: +64 from their 112), fees per share then 0 and 16,
  // pending 32 and 40. Only looked up for positions that could be worth a dollar with them (a tenth of that without).
  const feeable = priced.filter((p) => worth(p) >= MIN_USD / 10)
  const feeData = await slices(feeable.map((p) => p.pubkey), 4552, BINS * 48)
  feeable.forEach((p, i) => {
    if (!feeData[i]) return
    p.fees = [0n, 0n]
    for (let id = p.bins[0]; id <= p.bins[1]; id++) {
      const k = id - p.bins[0]
      const [d, o] = k < BINS ? [feeData[i], k * 48] : [p.full, SIZE + (k - BINS) * 112 + 64]
      const bin = binOf(p, id)
      if (!d || d.length < o + 48 || !bin) continue
      const share = shareOf(p, k) >> 64n
      p.fees = p.fees.map((x, j) => x + u64(d, o + 32 + j * 8) + (bin.feePerShare[j] > u128(d, o + j * 16) ? (share * (bin.feePerShare[j] - u128(d, o + j * 16))) >> 64n : 0n))
    }
    p.locked = p.lockedUntil > (pairs.get(p.pair).bySlot ? slot : now)
    const liquid = p.locked ? [0, 0] : p.liquid.map(Number)
    const fees = p.fees.map(Number)
    p.amounts = [0, 1].map((j) => liquid[j] + fees[j])
    p.payouts = (p.feeOwner === p.owner ? [[p.owner, p.amounts]] : [[p.owner, liquid], [p.feeOwner, fees]]).filter(([w]) => isWallet(w))
  })
  const valued = feeable.filter((p) => p.fees && worth(p) >= MIN_USD)
  log(`${ valued.length.toLocaleString() } worth $1 or more (${ valued.filter((p) => p.locked).length.toLocaleString() } locked, ${ valued.filter((p) => p.feeOwner !== p.owner).length.toLocaleString() } with fees going to another wallet); checking their transactions`)

  const ownerOf = new Map(valued.map((p) => [p.pubkey, p.owner]))
  const { last, mass } = await lastReal(valued.map((p) => p.pubkey), 5, async (a) => ownerOf.get(a), log)
  log(`ignoring mass-call days: ${ [...mass].map((d) => new Date(d * 86400e3).toISOString().slice(0, 10)).join(', ') || 'none' }`)
  const idle = valued.filter((p) => last.get(p.pubkey) !== null && last.get(p.pubkey) < cutoff)
  log(`${ idle.length.toLocaleString() } idle for a year`)
  fs.mkdirSync(CACHE, { recursive: true })
  fs.writeFileSync(path.join(CACHE, 'idle.json'), JSON.stringify(idle.map((p) => ({ pubkey: p.pubkey, owner: p.owner, feeOwner: p.feeOwner, pair: p.pair, bins: p.bins, mints: p.mints, amounts: p.amounts, locked: p.locked, usd: worth(p) }))))

  // One row per wallet and token.
  const sym = await symbols(mints)
  const byKey = new Map()
  for (const p of idle) {
    for (const [owner, amounts] of p.payouts) {
      p.mints.forEach((m, j) => {
        if (!price[m] || dec[m] == null || !amounts[j]) return
        const k = `${ owner } ${ m }`
        const e = byKey.get(k) || { owner, mint: m, amount: 0, positions: new Set() }
        e.amount += amounts[j] / 10 ** dec[m]
        e.positions.add(p.pubkey)
        byKey.set(k, e)
      })
    }
  }
  log(`${ new Set([...byKey.values()].map((e) => e.owner)).size.toLocaleString() } wallets`)
  return [...byKey.values()].map((e) => row(e.owner, 'meteora-dlmm-idle', `Liquidity and fees in ${ plural(e.positions.size, 'Meteora DLMM position', 'Meteora DLMM positions') } untouched for a year`,
    sym[e.mint], e.amount, e.amount * price[e.mint], 'Liquidity and fees in Meteora DLMM positions this wallet has not touched for a year. Removing the liquidity pays them out.',
    e.amount * price[e.mint], e.mint))
}

module.exports = { key: 'meteora-dlmm-idle', scan }
