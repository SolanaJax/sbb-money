// Kamino farm accounts with nothing staked: every wallet that ever staked in a Kamino farm (KMNO staking, Kamino
// liquidity vault tokens, kVault shares) got one, holding about 0.0073 SOL of rent. Unstaking leaves it behind, and
// closing it ("close_empty_user_state") pays the rent back to the wallet. Counted: accounts in farms not run for
// another protocol (in those, the rent goes to the farm's admin), with no stake, nothing pending and no rewards
// unclaimed, and no transaction for a year.
const { scanProgram, rpc, pool, memcmp, pk } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { solPrice } = require('../lib/prices')
const { isWallet, row, tally, plural } = require('../lib/rows')

const PROGRAM = 'FarmsPZpWu9i7Kky8tPN37rs2TpmMrAZrC7S7vJa91Hr'
const NONE = '11111111111111111111111111111111'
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
  // User state, sliced from 16: farm 0..32, owner 32..64, rewards unclaimed (10 x u64) 232..312, last claim times
  // 312..392, pending deposit 408..424, pending unstake 432..448 and its time 448..456, last stake time 496..504.
  // Filtered to farms not delegated and no active stake (408..424 in the account).
  const found = []
  let seen = 0
  await scanProgram(PROGRAM, [memcmp(0, discriminator('UserState')), memcmp(80, [0]), memcmp(408, Buffer.alloc(16))], { offset: 16, length: 504 }, (page) => {
    for (const a of page) {
      const d = a.data
      seen++
      if (!d.subarray(232, 312).every((b) => b === 0) || !d.subarray(408, 424).every((b) => b === 0) || !d.subarray(432, 448).every((b) => b === 0)) continue
      const owner = pk(d, 32)
      if (!isWallet(owner)) continue
      const times = [d.readBigUInt64LE(448), d.readBigUInt64LE(496), ...Array.from({ length: 10 }, (_, k) => d.readBigUInt64LE(312 + k * 8))]
      found.push({ pubkey: a.pubkey, farm: pk(d, 0), owner, lamports: a.lamports, touched: Number(times.reduce((m, x) => (x > m ? x : m), 0n)) })
    }
  })
  // Farms run for another protocol have a delegate authority (FarmState 7328..7360).
  const farms = [...new Set(found.map((f) => f.farm))]
  const delegated = new Set()
  for (let i = 0; i < farms.length; i += 100) {
    const r = await rpc('getMultipleAccounts', [farms.slice(i, i + 100), { encoding: 'base64', dataSlice: { offset: 7328, length: 32 } }])
    r.value.forEach((a, j) => { if (!a || pk(Buffer.from(a.data[0], 'base64'), 0) !== NONE) delegated.add(farms[i + j]) })
  }
  const quiet = found.filter((f) => !delegated.has(f.farm) && f.touched < cutoff)
  log(`${ seen.toLocaleString() } unstaked farm accounts, ${ found.length.toLocaleString() } empty and owned by a wallet, ${ quiet.length.toLocaleString() } not staked, unstaked or claimed in for a year; checking their transactions`)
  const ownerOf = new Map(quiet.map((f) => [f.pubkey, f.owner]))
  const { last, mass } = await lastReal(quiet.map((f) => f.pubkey), 3, async (a) => ownerOf.get(a))
  log(`ignoring mass-call days: ${ [...mass].map((d) => new Date(d * 86400e3).toISOString().slice(0, 10)).join(', ') || 'none' }`)
  const t = tally()
  for (const f of quiet) if (last.get(f.pubkey) !== null && last.get(f.pubkey) < cutoff) t.add(f.owner, f.lamports)
  log(`${ t.size().toLocaleString() } wallets with empty farm accounts idle for a year`)
  const sol = await solPrice()
  return t.entries().map(([owner, { n, lamports }]) => row(owner, 'kamino-farms-rent',
    plural(n, 'empty Kamino farm account', 'empty Kamino farm accounts'), 'SOL', lamports / 1e9, (lamports / 1e9) * sol,
    'Rent held by Kamino farm accounts this wallet unstaked from and never closed. Closing them pays it back.'))
}

module.exports = { key: 'kamino-farms-rent', scan }
