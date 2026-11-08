// Token-2022 transfer fees nobody collected. A token with a transfer fee holds back ("withholds") a cut of every
// transfer in the receiving token account, from where it can be gathered into the mint, and only the mint's withdraw
// authority can take it out ("withdraw_withheld_tokens_from_mint", "withdraw_withheld_tokens_from_accounts"). Counted:
// tokens with a price whose withdraw authority is a wallet with no transaction for a year, both what is in the mint
// and what is still in token accounts. Only tokens with the transfer fee as their first extension are found.
const { scanProgram, rpc, pool, memcmp, pk, u64 } = require('../lib/rpc')
const { prices, symbols } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
const NONE = '11111111111111111111111111111111'
const IDLE_DAYS = 365
const MASS_SHARE = 0.02
// Extension types: transfer fee config (on mints) and the withheld amount (on token accounts).
const FEE_CONFIG = 1
const FEE_AMOUNT = 2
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

// Withheld amount in a token account: walks its extensions (type u16, length u16, data), sliced from 166.
const withheldIn = (d) => {
  for (let o = 0; o + 4 <= d.length;) {
    const type = d.readUInt16LE(o)
    const len = d.readUInt16LE(o + 2)
    if (type === FEE_AMOUNT && o + 12 <= d.length) return u64(d, o + 4)
    if (!type) return 0n
    o += 4 + len
  }
  return 0n
}

const scan = async (log) => {
  // Mint with extensions: decimals 44, account type 165 (1 = mint), then the fee config at 166: type and length
  // 166..170, config authority 170..202, withdraw authority 202..234, withheld in the mint 234..242.
  const fees = []
  await scanProgram(TOKEN_2022, [memcmp(165, [1]), memcmp(166, [FEE_CONFIG, 0])], { offset: 0, length: 242 }, (page) => {
    for (const a of page) {
      const owner = pk(a.data, 202)
      // Copied so the page's whole response is not kept in memory with it.
      if (owner !== NONE && isWallet(owner)) fees.push({ mint: Buffer.from(a.pubkey).toString(), owner, decimals: a.data[44], inMint: u64(a.data, 234) })
    }
  })
  const price = await prices(fees.map((f) => f.mint))
  const priced = fees.filter((f) => price[f.mint])
  const owners = [...new Set(priced.map((f) => f.owner))]
  log(`${ fees.length.toLocaleString() } tokens with a transfer fee and a wallet as withdraw authority, ${ priced.length.toLocaleString() } with a price; checking ${ owners.length.toLocaleString() } authorities' transactions`)
  const { last, mass } = await lastReal(owners, 3, async (a) => a)
  log(`ignoring mass-call days: ${ [...mass].map((d) => new Date(d * 86400e3).toISOString().slice(0, 10)).join(', ') || 'none' }`)
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  const idle = priced.filter((f) => last.get(f.owner) !== null && last.get(f.owner) < cutoff)
  // Token accounts of each (account type 165 = 2), with their extensions from 166.
  const inAccounts = await pool(idle, 4, async (f) => {
    let sum = 0n
    await scanProgram(TOKEN_2022, [memcmp(0, f.mint), memcmp(165, [2])], { offset: 166, length: 64 }, (page) => {
      for (const a of page) sum += withheldIn(a.data)
    })
    return sum
  })
  const sym = await symbols(idle.map((f) => f.mint))
  const rows = idle.map((f, i) => {
    const amount = Number(f.inMint + inAccounts[i]) / 10 ** f.decimals
    return row(f.owner, 'token-2022-withheld', `Uncollected transfer fees: ${ sym[f.mint] }`, sym[f.mint], amount, amount * price[f.mint], '', amount * price[f.mint], f.mint)
  }).filter((r) => r.amount > 0)
  log(`${ idle.length.toLocaleString() } tokens whose authority has been idle for a year, ${ rows.length.toLocaleString() } with fees waiting`)
  return rows
}

module.exports = { key: 'token-2022-withheld', scan }
