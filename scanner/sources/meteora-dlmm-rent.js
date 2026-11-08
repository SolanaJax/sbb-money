// Meteora DLMM liquidity positions with nothing left in them: no liquidity, and no fees or rewards waiting. Each holds
// about 0.057 SOL of rent until its owner closes it ("close_position2"), which pays it all back. Counted: standard
// positions (70 bins) owned by a wallet with no transaction for a year. Wider positions are left out.
// Meteora's own crank touched nearly every position on 2025-12-31 ("ResetPositionTombstoneFields"), which lastReal
// skips as a mass call.
const { scanProgram, rpc, pool, memcmp, pk, i64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { solPrice } = require('../lib/prices')
const { isWallet, row, tally, plural } = require('../lib/rows')

const PROGRAM = 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo'
const SIZE = 8120
const IDLE_DAYS = 365
const MASS_SHARE = 0.02
const dayOf = (t) => Math.floor(t / 86400)

// When each address's owner last used it: the time of its latest transaction, skipping days of mass calls. A day on
// which more than 2% of the addresses had their latest transaction is checked on a few of those transactions; if
// none was signed by the account's owner, it was someone else (a bot, or the protocol's own crank) touching every
// account, and that day is skipped. 0 if an account only ever had such transactions, null when unknown (all `limit`
// on such days, or the lookup failed). 4 lookups at a time.
const lastReal = async (addresses, limit, ownerOf) => {
  const sigs = await pool(addresses, 4, (a) => rpc('getSignaturesForAddress', [a, { limit }]).catch(() => null))
  const byDay = new Map()
  addresses.forEach((a, i) => {
    const s = sigs[i] && sigs[i][0]
    if (!s) return
    const day = dayOf(s.blockTime || 0)
    if (!byDay.has(day)) byDay.set(day, [])
    byDay.get(day).push([a, s.signature])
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
    const real = s && s.find((x) => !mass.has(dayOf(x.blockTime || 0)))
    return [a, !s ? null : real ? real.blockTime || 0 : s.length < limit ? 0 : null]
  }))
  return { last, mass }
}

const scan = async (log) => {
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  // Slice from the owner (40..72) through the 70 liquidity shares (72..1192).
  const empty = []
  let seen = 0
  await scanProgram(PROGRAM, [memcmp(0, discriminator('PositionV2')), { dataSize: SIZE }], { offset: 40, length: 1152 }, (page) => {
    for (const a of page) if (a.data.subarray(32).every((b) => b === 0) && isWallet(pk(a.data, 0))) empty.push({ pubkey: a.pubkey, owner: pk(a.data, 0), lamports: a.lamports })
    seen += page.length
  })
  log(`${ seen.toLocaleString() } standard positions, ${ empty.length.toLocaleString() } owned by a wallet with no liquidity left`)
  // Reward infos (70 x 48 from 1192) and fee infos (70 x 48 from 4552), each with two u64 amounts owed at +32 and +40,
  // then the bin range and last_updated_at (7920).
  const batches = []
  for (let i = 0; i < empty.length; i += 100) batches.push(empty.slice(i, i + 100))
  const settled = (await pool(batches, 4, async (b) => {
    const r = await rpc('getMultipleAccounts', [b.map((p) => p.pubkey), { encoding: 'base64', dataSlice: { offset: 1192, length: 6736 } }])
    return b.filter((p, i) => {
      if (!r.value[i]) return false
      const d = Buffer.from(r.value[i].data[0], 'base64')
      for (let k = 0; k < 140; k++) if (d.readBigUInt64LE(k * 48 + 32) || d.readBigUInt64LE(k * 48 + 40)) return false
      return Number(i64(d, 7920 - 1192)) < cutoff
    })
  })).flat()
  log(`${ settled.length.toLocaleString() } with no fees or rewards owed and not updated for a year; checking their transactions`)
  const ownerOf = new Map(settled.map((p) => [p.pubkey, p.owner]))
  const { last, mass } = await lastReal(settled.map((p) => p.pubkey), 5, async (a) => ownerOf.get(a))
  log(`ignoring mass-call days: ${ [...mass].map((d) => new Date(d * 86400e3).toISOString().slice(0, 10)).join(', ') || 'none' }`)
  const t = tally()
  for (const p of settled) if (last.get(p.pubkey) !== null && last.get(p.pubkey) < cutoff) t.add(p.owner, p.lamports)
  log(`${ t.size().toLocaleString() } wallets with empty positions idle for a year`)
  const sol = await solPrice()
  return t.entries().map(([owner, { n, lamports }]) => row(owner, 'meteora-dlmm-rent',
    plural(n, 'empty Meteora DLMM position', 'empty Meteora DLMM positions'), 'SOL', lamports / 1e9, (lamports / 1e9) * sol,
    'Rent held by Meteora DLMM positions this wallet emptied but never closed. Closing them pays it back.'))
}

module.exports = { key: 'meteora-dlmm-rent', scan }
