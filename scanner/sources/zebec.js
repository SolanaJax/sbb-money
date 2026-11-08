// Zebec, the 2022 Solana app for paying people by the second (payment streams). It has moved on to cards and payroll,
// but its streaming program still runs. SOL or tokens put into a Zebec vault and not promised to a stream still come
// back to whoever put them there (NativeWithdrawal, TokenWithdrawal), and a stream that ended but was never collected
// still pays its receiver from the sender's vault (WithdrawStream, WithdrawTokenStream, less Zebec's fee). Only vaults
// and streams with no transaction for a year are counted.
const { PublicKey } = require('@solana/web3.js')
const { rpc, programAccounts, accounts, pool, memcmp, pk, u64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols, SOL } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = 'zbcKGdAmXfthXY3rEPBzexVByT2cqRqCZb9NwWdGQ2T'
const PROGRAM_KEY = new PublicKey(PROGRAM)
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const NONE = '11111111111111111111111111111111'
const IDLE_DAYS = 365
// A vault is a 0-byte account: it must keep this much SOL while it holds anything.
const VAULT_RENT = 890880n

const seed = (s) => (s.length >= 32 ? new PublicKey(s).toBuffer() : Buffer.from(s))
const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds.map(seed), PROGRAM_KEY)[0].toBase58()
const vaultOf = (sender) => pda(sender)
const min = (a, b) => (a < b ? a : b)
const max = (a, b) => (a > b ? a : b)

const scan = async (log) => {
  const now = Math.floor(Date.now() / 1000)
  const cutoff = now - IDLE_DAYS * 86400
  const vaults = new Map((await programAccounts(PROGRAM, [{ dataSize: 0 }])).map((v) => [v.pubkey, { lamports: BigInt(v.lamports), tokens: new Map() }]))

  // Stream (SOL): start 8, end 16, amount 24, paused 32, withdraw limit 40, sender 48..80, receiver 80..112, withdrawn
  // 112, fee owner 128..160, fee (1/10,000ths) 160, paused amount 168. StreamToken: start 8, end 16, paused 24, withdraw
  // limit 32, amount 40, sender 48..80, receiver 80..112, mint 112..144, withdrawn 144, fee owner 160..192, fee 192,
  // paused amount 200.
  const streams = [
    ...(await programAccounts(PROGRAM, [memcmp(0, discriminator('Stream'))], { offset: 0, length: 176 })).map(({ pubkey, data: d }) => ({
      pubkey, mint: SOL, end: u64(d, 16), amount: u64(d, 24), paused: u64(d, 32), limit: u64(d, 40), sender: pk(d, 48), receiver: pk(d, 80), withdrawn: u64(d, 112), fee: u64(d, 160), pausedAmt: u64(d, 168)
    })),
    ...(await programAccounts(PROGRAM, [memcmp(0, discriminator('StreamToken'))], { offset: 0, length: 208 })).map(({ pubkey, data: d }) => ({
      pubkey, mint: pk(d, 112), end: u64(d, 16), paused: u64(d, 24), limit: u64(d, 32), amount: u64(d, 40), sender: pk(d, 48), receiver: pk(d, 80), withdrawn: u64(d, 144), fee: u64(d, 192), pausedAmt: u64(d, 200)
    }))
  ]

  // Tokens sit in each vault's own token accounts.
  const keys = [...vaults.keys()]
  const held = await pool(keys, 4, (v) => rpc('getTokenAccountsByOwner', [v, { programId: TOKEN }, { encoding: 'base64', dataSlice: { offset: 0, length: 72 } }]))
  keys.forEach((v, i) => {
    for (const a of held[i].value) {
      const d = Buffer.from(a.account.data[0], 'base64')
      if (u64(d, 64) > 0n) vaults.get(v).tokens.set(pk(d, 0), u64(d, 64))
    }
  })
  const mints = [...new Set([...vaults.values()].flatMap((v) => [...v.tokens.keys()]))]
  const [price, dec, sym] = await Promise.all([prices([...mints, SOL]), decimals(mints), symbols(mints)])
  dec[SOL] = 9
  sym[SOL] = 'SOL'
  const usd = (mint, raw) => Number(raw) / 10 ** dec[mint] * (price[mint] || 0)
  const worth = keys.filter((k) => {
    const v = vaults.get(k)
    return usd(SOL, max(0n, v.lamports - VAULT_RENT)) + [...v.tokens].reduce((s, [m, raw]) => s + usd(m, raw), 0) >= 1
  })

  // Whose vault is whose: the vault is the address made from its sender's key, so the sender is found among the
  // senders of streams or among the signers of the vault's latest transactions.
  const senderOf = new Map(streams.map((s) => [vaultOf(s.sender), s.sender]))
  const lastOf = new Map()
  await pool(worth, 4, async (v) => {
    const sigs = await rpc('getSignaturesForAddress', [v, { limit: 4 }])
    lastOf.set(v, sigs[0] ? sigs[0].blockTime || 0 : 0)
    for (const s of sigs) {
      if (senderOf.has(v)) break
      const tx = await rpc('getTransaction', [s.signature, { maxSupportedTransactionVersion: 0 }])
      if (!tx) continue
      const m = tx.transaction.message
      const signer = m.accountKeys.slice(0, m.header.numRequiredSignatures).find((k) => vaultOf(k) === v)
      if (signer) senderOf.set(v, signer)
    }
  })

  // What each sender has promised to streams and not yet paid (withdraw_sol / withdraw_token accounts, amount at 8).
  // A depositor can only take out what is above it; a receiver is paid out of it.
  const owedKeys = []
  for (const v of worth) {
    const s = senderOf.get(v)
    if (!s) continue
    owedKeys.push([v, SOL, pda('withdraw_sol', s)])
    for (const m of vaults.get(v).tokens.keys()) owedKeys.push([v, m, pda('withdraw_token', s, m)])
  }
  const owedAcc = await accounts(owedKeys.map(([, , k]) => k))
  const owed = new Map(owedKeys.map(([v, m], i) => [`${ v } ${ m }`, owedAcc[i] ? u64(owedAcc[i].data, 8) : 0n]))

  // One row per wallet and position, however many streams are behind it.
  const byKey = new Map()
  const put = (owner, position, mint, raw, backedShare = 1) => {
    if (raw <= 0n || !isWallet(owner) || owner === NONE || dec[mint] == null) return false
    const amount = Number(raw) / 10 ** dec[mint]
    const value = amount * (price[mint] || 0)
    const e = byKey.get(`${ owner } ${ position }`)
    if (!e) byKey.set(`${ owner } ${ position }`, row(owner, 'zebec', position, sym[mint], amount, value, '', value * backedShare, mint === SOL ? null : mint))
    else {
      e.amount += amount
      e.value += value
      e.backed += value * backedShare
    }
    return true
  }
  let deposits = 0
  for (const v of worth) {
    const s = senderOf.get(v)
    if (!s || lastOf.get(v) >= cutoff) continue
    const vault = vaults.get(v)
    const solFree = vault.lamports - max(VAULT_RENT, owed.get(`${ v } ${ SOL }`))
    for (const [mint, raw] of [[SOL, solFree], ...[...vault.tokens].map(([m, r]) => [m, r - owed.get(`${ v } ${ m }`)])]) {
      if (put(s, `${ sym[mint] } left in a Zebec vault`, mint, raw)) deposits++
    }
  }

  // Finished (or paused) streams: the receiver can take amount (or the paused limit) less what was paused away and
  // what they already took, all or nothing, from the sender's vault and promised balance. Receivers of one vault and
  // token share it if it holds less than they are owed together.
  const due = streams.map((s) => {
    const base = s.paused === 1n ? s.limit : s.amount
    const raw = base - s.pausedAmt - s.withdrawn
    const vault = vaults.get(vaultOf(s.sender))
    const inVault = !vault ? 0n : s.mint === SOL ? vault.lamports - VAULT_RENT : vault.tokens.get(s.mint) || 0n
    return { ...s, vault: vaultOf(s.sender), raw, inVault }
  }).filter((s) => (s.end <= BigInt(now) || s.paused === 1n) && s.raw > 0n && s.raw <= s.inVault && isWallet(s.receiver))
  const streamOwedKeys = due.map((s) => (s.mint === SOL ? pda('withdraw_sol', s.sender) : pda('withdraw_token', s.sender, s.mint)))
  const streamOwed = await accounts(streamOwedKeys)
  due.forEach((s, i) => { s.promised = streamOwed[i] ? u64(streamOwed[i].data, 8) : 0n })
  const paid = due.filter((s) => s.raw <= s.promised)
  const streamLast = await pool(paid, 4, (s) => rpc('getSignaturesForAddress', [s.pubkey, { limit: 1 }]).then((r) => (r[0] ? r[0].blockTime || 0 : 0)))
  const totals = new Map()
  for (const s of paid) totals.set(`${ s.vault } ${ s.mint }`, (totals.get(`${ s.vault } ${ s.mint }`) || 0n) + s.raw)
  let collected = 0
  paid.forEach((s, i) => {
    if (streamLast[i] >= cutoff) return
    const pot = min(s.inVault, s.promised)
    const total = totals.get(`${ s.vault } ${ s.mint }`)
    const share = total > pot ? Number(pot) / Number(total) : 1
    if (put(s.receiver, `${ sym[s.mint] } streamed to you on Zebec, never collected`, s.mint, s.raw * (10000n - s.fee) / 10000n, share)) collected++
  })
  log(`${ vaults.size.toLocaleString() } vaults (${ worth.length } worth $1 or more, ${ worth.filter((v) => senderOf.has(v)).length } with a known sender), ${ streams.length } streams; ${ deposits } idle deposits, ${ collected } finished streams never collected`)
  return [...byKey.values()]
}

module.exports = { key: 'zebec', scan }
