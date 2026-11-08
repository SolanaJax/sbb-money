// Durable nonce accounts: small System accounts (80 bytes, about 0.0015 SOL of rent each) that let a transaction be
// signed now and sent later. Trading bots and some apps create them by the thousand. Their authority can withdraw
// everything in them at any time ("solana withdraw-from-nonce-account"). Counted per authority wallet, only where the
// authority itself has had no transaction for a year: using a nonce takes the authority's signature, so none of its
// nonces can have been used either.
const fs = require('node:fs')
const path = require('node:path')
const { scanProgram, rpc, pool, pk } = require('../lib/rpc')
const { solPrice } = require('../lib/prices')
const { isWallet, row, tally, plural } = require('../lib/rows')

const SYSTEM = '11111111111111111111111111111111'
const IDLE_DAYS = 365
const MIN_USD = 1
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
  const t = tally()
  // Each authority's nonce accounts: the site's button needs their addresses, and the page has no way to find them
  // (getProgramAccounts on the System program is refused, and a wallet's history misses nonces another wallet paid for).
  const held = new Map()
  let seen = 0
  // Nonce account: version u32 0..4, state u32 4..8 (1 = initialized), authority 8..40.
  await scanProgram(SYSTEM, [{ dataSize: 80 }], { offset: 0, length: 40 }, (page) => {
    for (const a of page) {
      if (a.data.readUInt32LE(4) !== 1) continue
      const authority = pk(a.data, 8)
      t.add(authority, a.lamports)
      if (!held.has(authority)) held.set(authority, [])
      held.get(authority).push(a.pubkey)
    }
    seen += page.length
    if (seen % 500000 < page.length) log(`${ seen.toLocaleString() } accounts read`)
  })
  const sol = await solPrice()
  // Smaller holdings would be dropped as under $1 anyway; this keeps the lookups to authorities that matter.
  const big = t.entries().filter(([owner, { lamports }]) => isWallet(owner) && (lamports / 1e9) * sol >= MIN_USD)
  log(`${ seen.toLocaleString() } nonce accounts, ${ t.size().toLocaleString() } authorities, ${ big.length.toLocaleString() } wallets holding $${ MIN_USD }+ in them; checking their transactions`)
  const { last, mass } = await lastReal(big.map(([owner]) => owner), 3, async (a) => a)
  log(`ignoring mass-call days: ${ [...mass].map((d) => new Date(d * 86400e3).toISOString().slice(0, 10)).join(', ') || 'none' }`)
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  const idle = big.filter(([owner]) => last.get(owner) !== null && last.get(owner) < cutoff)
  // out/durable-nonces-accounts.json: { authority: [nonce account, ...] } for the wallets counted, which build-index.js
  // turns into v2/nonces/ for the page.
  fs.writeFileSync(path.join(__dirname, '..', 'out', 'durable-nonces-accounts.json'), JSON.stringify(Object.fromEntries(idle.map(([owner]) => [owner, held.get(owner)]))))
  return idle.map(([owner, { n, lamports }]) => row(owner, 'durable-nonces',
    plural(n, 'durable nonce account', 'durable nonce accounts'), 'SOL', lamports / 1e9, (lamports / 1e9) * sol,
    'SOL held by durable nonce accounts this wallet controls, unused for over a year. Withdrawing from them pays it back.'))
}

module.exports = { key: 'durable-nonces', scan }
