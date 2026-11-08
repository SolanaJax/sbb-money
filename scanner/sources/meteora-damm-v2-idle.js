// Meteora DAMM v2 liquidity positions with money still in them that nobody has touched for a year. Removing the
// liquidity ("remove_all_liquidity") and claiming the fees ("claim_position_fee"), signed by whoever holds the position
// NFT, pays out the position's share of the pool's two tokens plus the trading fees it earned since it was last
// touched. Many positions are locked for good (launchpads lock the liquidity of every coin they move to a pool) but
// still earn fees for the NFT's holder. Counted: positions worth $1 or more whose NFT a wallet holds, with no
// transaction for a year: their unlocked liquidity and the fees on all of it. Liquidity still vesting and rewards some
// pools pay are not counted. Positions with no liquidity and nothing owed are meteora-damm-v2-rent's. The transaction
// lookups take a while and are saved as they go, in the system's temp folder, so a rerun the same day picks up where
// it stopped.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { PublicKey } = require('@solana/web3.js')
const { scanProgram, rpc, pool, accountsMany, memcmp, pk, u64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols } = require('../lib/prices')
const { isWallet, row, plural } = require('../lib/rows')

const PROGRAM = 'cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG'
const IDLE_DAYS = 365
const MASS_SHARE = 0.02
const MIN_USD = 1
// Pools in this fee mode work as a plain constant product pool: x * y = k, with no price range.
const COMPOUNDING = 2
const Q256 = 1n << 256n
const CACHE = path.join(os.tmpdir(), `meteora-damm-v2-idle-${ new Date().toISOString().slice(0, 10) }`)
const ATA = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const ataOf = (owner, mint, program) => PublicKey.findProgramAddressSync([new PublicKey(owner).toBuffer(), new PublicKey(program).toBuffer(), new PublicKey(mint).toBuffer()], ATA)[0].toBase58()
const dayOf = (t) => Math.floor(t / 86400)
const u128 = (buf, offset) => u64(buf, offset) + (u64(buf, offset + 8) << 64n)
const u256 = (buf, offset) => u128(buf, offset) + (u128(buf, offset + 16) << 128n)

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

// Slices of many accounts, 100 a call, 4 calls at a time.
const slices = async (keys, offset, length) => {
  const batches = []
  for (let i = 0; i < keys.length; i += 100) batches.push(keys.slice(i, i + 100))
  return (await pool(batches, 4, async (b) => {
    const r = await rpc('getMultipleAccounts', [b, { encoding: 'base64', dataSlice: { offset, length } }])
    return r.value.map((a) => (a ? Buffer.from(a.data[0], 'base64') : null))
  })).flat()
}

const scan = async (log) => {
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  // Position, sliced from 8: pool 0..32, NFT mint 32..64, fees per liquidity at the last update 64..128 (u256 each),
  // fees pending then 128..144, unlocked, vesting and locked liquidity 144..192.
  const positions = []
  let seen = 0
  await scanProgram(PROGRAM, [memcmp(0, discriminator('Position')), { dataSize: 408 }], { offset: 8, length: 192 }, (page) => {
    for (const a of page) {
      const d = a.data
      seen++
      if (d.subarray(128, 192).every((b) => b === 0)) continue
      positions.push({ pubkey: a.pubkey, poolId: pk(d, 0), mint: pk(d, 32), checkpoints: [u256(d, 64), u256(d, 96)], pending: [u64(d, 128), u64(d, 136)], unlocked: u128(d, 144), total: u128(d, 144) + u128(d, 160) + u128(d, 176) })
    }
  })
  log(`${ seen.toLocaleString() } positions, ${ positions.length.toLocaleString() } with liquidity or fees owed`)

  // Pool, sliced from 168: mints 0..64, liquidity 192..208, sqrt price range and price 256..304 (x 2^64), fee mode
  // 316, fees per liquidity 320..384 (u256 each, x 2^128), reserves of a compounding pool 512..528.
  const poolIds = [...new Set(positions.map((p) => p.poolId))]
  const poolData = await slices(poolIds, 168, 528)
  const pools = new Map()
  poolIds.forEach((id, i) => {
    const d = poolData[i]
    if (d && d.length === 528) pools.set(id, { mints: [pk(d, 0), pk(d, 32)], liquidity: u128(d, 192), range: [u128(d, 256), u128(d, 272)], sqrtPrice: u128(d, 288), compounding: d[316] === COMPOUNDING, global: [u256(d, 320), u256(d, 352)], reserves: [u64(d, 512), u64(d, 520)] })
  })
  log(`${ pools.size.toLocaleString() } pools`)

  // What removing the unlocked liquidity pays out (rounded down, as the program does): L x (1/sqrt(P) - 1/sqrt(P max))
  // of token A and L x (sqrt(P) - sqrt(P min)) of B, or the liquidity's share of the reserves in a compounding pool.
  // Fees: what was pending plus all the liquidity x the growth of fees per liquidity since the last update, >> 128.
  const located = positions.flatMap((p) => {
    const w = pools.get(p.poolId)
    if (!w) return []
    const L = p.unlocked
    const liquid = !L || !(w.compounding || w.sqrtPrice) ? [0n, 0n] : w.compounding
      ? w.reserves.map((r) => (w.liquidity ? L * r / w.liquidity : 0n))
      : [L * (w.range[1] - w.sqrtPrice) / (w.sqrtPrice * w.range[1]), (L * (w.sqrtPrice - w.range[0])) >> 128n]
    const fees = [0, 1].map((j) => p.pending[j] + ((p.total * (((w.global[j] - p.checkpoints[j]) % Q256 + Q256) % Q256)) >> 128n))
    return [{ ...p, mints: w.mints, amounts: [0, 1].map((j) => Number(liquid[j] + fees[j])) }]
  })

  // Jupiter prices for the tokens that matter. Asking about every token in these pools (hundreds of thousands, nearly
  // all dead coins) would take hours, so first those in 3 or more pools (SOL, USDC and the like), then the other token
  // of positions whose priced side is worth 25 cents or more. A position wholly in a token outside both is left out.
  const count = new Map()
  for (const w of pools.values()) for (const m of w.mints) count.set(m, (count.get(m) || 0) + 1)
  const base = [...count].filter(([, n]) => n >= 3).map(([m]) => m)
  const [price, dec] = await Promise.all([prices(base), decimals(base)])
  const usdOf = (m, raw) => (price[m] && dec[m] != null ? raw / 10 ** dec[m] * price[m] : 0)
  const worth = (p) => p.mints.reduce((s, m, j) => s + usdOf(m, p.amounts[j]), 0)
  const others = [...new Set(located.filter((p) => worth(p) >= 0.25).flatMap((p) => p.mints))].filter((m) => !(m in price))
  const [more, moreDec] = await Promise.all([prices(others), decimals(others)])
  Object.assign(price, more)
  Object.assign(dec, moreDec)
  const valued = located.filter((p) => worth(p) >= MIN_USD)
  const mints = [...new Set(valued.flatMap((p) => p.mints))].filter((m) => price[m])
  log(`${ base.length.toLocaleString() } tokens in 3 or more pools and ${ others.length.toLocaleString() } more priced; ${ valued.length.toLocaleString() } positions worth $1 or more (${ valued.filter((p) => p.total > p.unlocked).length.toLocaleString() } with some liquidity locked); looking up who holds them`)

  // Only positions whose NFT a wallet holds are looked up.
  const holder = await holders([...new Set(valued.map((p) => p.mint))])
  const owned = valued.map((p) => ({ ...p, owner: holder.get(p.mint) })).filter((p) => p.owner && isWallet(p.owner))
  const ownerOf = new Map(owned.map((p) => [p.pubkey, p.owner]))
  const { last, mass } = await lastReal(owned.map((p) => p.pubkey), 3, async (a) => ownerOf.get(a), log)
  log(`ignoring mass-call days: ${ [...mass].map((d) => new Date(d * 86400e3).toISOString().slice(0, 10)).join(', ') || 'none' }`)
  const idle = owned.filter((p) => last.get(p.pubkey) !== null && last.get(p.pubkey) < cutoff)
  log(`${ owned.length.toLocaleString() } with the NFT held by a wallet, ${ idle.length.toLocaleString() } of those idle for a year`)
  fs.mkdirSync(CACHE, { recursive: true })
  fs.writeFileSync(path.join(CACHE, 'idle.json'), JSON.stringify(idle.map((p) => ({ pubkey: p.pubkey, owner: p.owner, mint: p.mint, poolId: p.poolId, mints: p.mints, amounts: p.amounts, locked: p.total > p.unlocked, usd: worth(p) }))))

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
  return [...byKey.values()].map((e) => row(e.owner, 'meteora-damm-v2-idle', `Liquidity and fees in ${ plural(e.positions.size, 'Meteora DAMM v2 position', 'Meteora DAMM v2 positions') } untouched for a year`,
    sym[e.mint], e.amount, e.amount * price[e.mint], 'Liquidity and fees in Meteora DAMM v2 positions this wallet has not touched for a year. Removing the liquidity and claiming the fees pays them out.',
    e.amount * price[e.mint], e.mint))
}

module.exports = { key: 'meteora-damm-v2-idle', scan }
