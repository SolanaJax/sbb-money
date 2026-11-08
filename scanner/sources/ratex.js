// RateX, the Solana yield trading app whose site now only shows a maintenance notice. When its markets closed,
// RateX moved what each user had left into a claims program: a "withdrawable tokens" record per user and token, paid
// out by its WithdrawTokens instruction to that user. Principal tokens (PT) from closed markets, still in wallets, are
// paid out by the same program (BurnPtForUnderlying) at a fixed rate per PT. Markets RateX still runs are not counted.
const { scanProgram, rpc, pool, memcmp, pk, u64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = 'raTejbjhXcMjSSq9SzkkdzxeWzttF1jz94F8CtvU9Ss'
const VAULT_AUTHORITY = 'CWUa8gQvYAtHT6zqKvBfELMqvYBAWwjb8Vaogm3JaWR5'
const TOKEN_PROGRAMS = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']
const RATE_SCALE = 1_000_000_000n

const add = (map, key, raw) => map.set(key, (map.get(key) || 0n) + raw)

// Every token account of a mint, from Helius's token account index (1,000 a page).
const holdersOf = async (mint) => {
  const all = []
  for (let page = 1; ; page++) {
    const r = await rpc('getTokenAccounts', { mint, limit: 1000, page })
    all.push(...r.token_accounts)
    if (r.token_accounts.length < 1000) return all
  }
}

const scan = async (log) => {
  // WithdrawableTokens: user 8..40, market program it came from 48..80, mint 80..112, amount 112..120.
  const claims = (await scanProgram(PROGRAM, [memcmp(0, discriminator('WithdrawableTokens'))], { offset: 0, length: 120 }))
    .map((c) => ({ owner: pk(c.data, 8), mint: pk(c.data, 80), raw: u64(c.data, 112) }))
    .filter((c) => c.raw > 0n)
  // PtRate: PT mint 8..40, underlying mint 40..72, underlying paid per PT 72..80 (scaled by 1e9, in raw units).
  const rates = (await scanProgram(PROGRAM, [memcmp(0, discriminator('PtRate'))], { offset: 0, length: 80 }))
    .map((r) => ({ pt: pk(r.data, 8), mint: pk(r.data, 40), rate: u64(r.data, 72) }))
  const pts = []
  await pool(rates, 4, async (r) => {
    for (const h of await holdersOf(r.pt)) {
      const raw = BigInt(h.amount) * r.rate / RATE_SCALE
      if (raw > 0n) pts.push({ owner: h.owner, mint: r.mint, raw })
    }
  })
  log(`${ claims.length.toLocaleString() } withdrawable token records, ${ pts.length.toLocaleString() } token accounts holding PT from ${ rates.length } closed markets`)

  // What the claims program holds per token, against all it owes, so a token it is short of is only counted in part.
  const held = new Map()
  for (const programId of TOKEN_PROGRAMS) {
    const got = await rpc('getTokenAccountsByOwner', [VAULT_AUTHORITY, { programId }, { encoding: 'base64', dataSlice: { offset: 0, length: 72 } }])
    for (const t of got.value) {
      const d = Buffer.from(t.account.data[0], 'base64')
      add(held, pk(d, 0), u64(d, 64))
    }
  }
  const owed = new Map()
  for (const c of claims) add(owed, c.mint, c.raw)
  for (const p of pts) add(owed, p.mint, p.raw)
  const share = (m) => (owed.get(m) ? Math.min(1, Number(held.get(m) || 0n) / Number(owed.get(m))) : 0)

  const mints = [...owed.keys()]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  const byKey = new Map()
  const tallyUp = (kind, owner, mint, raw) => {
    if (!isWallet(owner) || dec[mint] == null) return
    const k = `${ kind } ${ owner } ${ mint }`
    const e = byKey.get(k) || { kind, owner, mint, n: 0, amount: 0 }
    e.n++
    e.amount += Number(raw) / 10 ** dec[mint]
    byKey.set(k, e)
  }
  for (const c of claims) tallyUp('claim', c.owner, c.mint, c.raw)
  for (const p of pts) tallyUp('pt', p.owner, p.mint, p.raw)
  return [...byKey.values()].map((e) => {
    const value = e.amount * (price[e.mint] || 0)
    const position = e.kind === 'claim'
      ? `Left on RateX after its markets closed: ${ sym[e.mint] }`
      : `RateX principal tokens (PT) that pay out ${ sym[e.mint] }`
    return row(e.owner, 'ratex', position, sym[e.mint], e.amount, value, '', value * share(e.mint), e.mint)
  })
}

module.exports = { key: 'ratex', scan }
