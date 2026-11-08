// PsyOptions and its PsyFi option vaults (Mithraic Labs), wound down in 2024. What users can still take out themselves:
// - PsyFi vault shares: "withdraw" burns them for the vault's collateral, less a 0.1% fee.
// - PsyFi V1 vault shares: the V1 vaults moved their collateral into V2 vault shares. Exiting a V1 vault swaps its
//   shares for their part of those, which are then withdrawn as above.
// - V1 deposits and withdrawals the vault processed but the owner never claimed: the owner claims them (deposits pay
//   V1 shares, withdrawals pay the collateral). The same for withdrawals from PsyFi's market-making vault.
// - Vault shares staked in PsyFi staking: claiming the empty rewards up to the last epoch, then unstaking returns them.
// - PsyOptions American writer tokens of expired options: burning them returns the collateral left in the market.
const { scanProgram, accountsMany, rpc, memcmp, pk, u64, i64, pool } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols, SOL } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const V2 = 'PSYFiYqguvMXwpDooGdYV6mju92YEbFobbvW617VNcq'
const V1 = 'TAPfz9p6pRpeWPqBvZVB58sRqcvX4j6SteZNmyKgV2s'
const MM = 'PSYAFJTojpfAjYcHMcFdU89s5hwKA6hgihnvD9Hitue'
const STAKE = 'pSystkitWgLkzprdAvraP8DSBiXwee715wiSXGJe8yr'
const AMERICAN = 'R2y9ip6mxmWUj4pt54jP2hz2dgvMozy9VTSwMWE7evs'
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'

const POSITIONS = {
  v2: (s) => `PsyFi vault shares: ${ s }`,
  staked: (s) => `Staked PsyFi vault shares: ${ s }`,
  v1: (s) => `PsyFi V1 vault shares: ${ s }`,
  deposit: (s) => `Unclaimed PsyFi V1 deposit: ${ s }`,
  withdrawal: (s) => `Unclaimed PsyFi V1 withdrawal: ${ s }`,
  mm: (s) => `Unclaimed PsyFi withdrawal: ${ s }`,
  american: (s) => `Expired PsyOptions option collateral: ${ s }`
}
const NOTES = {
  v1: 'Exit the V1 vault for V2 vault shares, then withdraw those.',
  deposit: 'Claim the deposit for V1 vault shares, exit for V2 vault shares, then withdraw those.',
  staked: 'Claim rewards, unstake, then withdraw the vault shares.'
}

const u128 = (buf, o) => buf.readBigUInt64LE(o) + (buf.readBigUInt64LE(o + 8) << 64n)

// Token accounts of a mint that hold some: [{ owner, raw }].
const holders = async (mint) => (await scanProgram(TOKEN, [{ dataSize: 165 }, memcmp(0, mint)], { offset: 32, length: 40 }))
  .map((h) => ({ owner: pk(h.data, 0), raw: u64(h.data, 32) }))
  .filter((h) => h.raw > 0n)

// V1 receipts do not store their owner (it is only in the address seeds): the wallet that signed the receipt's
// instructions is it, and the program rejects any other signer.
const receiptOwner = async (receipt) => {
  const sigs = (await rpc('getSignaturesForAddress', [receipt, { limit: 1000 }])).filter((s) => !s.err).reverse()
  for (const s of sigs) {
    const tx = await rpc('getTransaction', [s.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }])
    const ix = tx && tx.transaction.message.instructions.find((i) => i.programId === V1 && i.accounts && i.accounts[1] === receipt)
    if (ix) return ix.accounts[0]
  }
  return null
}

const scan = async (log) => {
  // V2 vault: collateral mint 232..264, share mint 296..328, withdrawal fee (bps) 406..414, share supply 512..520,
  // collateral held 520..528. A share withdraws collateral * shares / supply, less the fee.
  const v2 = (await scanProgram(V2, [memcmp(0, discriminator('VaultAccount'))], { offset: 0, length: 528 }))
    .map((v) => ({ key: v.pubkey, coll: pk(v.data, 232), share: pk(v.data, 296), fee: Number(u64(v.data, 406)), supply: u64(v.data, 512), held: u64(v.data, 520) }))
    .filter((v) => v.supply > 0n && v.held > 0n)
  // share mint -> { mint: collateral mint, per: raw collateral per raw share }
  const worth = new Map(v2.map((v) => [v.share, { mint: v.coll, per: Number(v.held) / Number(v.supply) * (1 - v.fee / 1e4) }]))

  // V1 vault: token accounts 104 (collateral), 168 (processed withdrawals), 232 (shares of processed deposits);
  // collateral mint 296..328, share mint 360..392.
  const v1 = (await scanProgram(V1, [memcmp(0, discriminator('VaultAccount'))], { offset: 0, length: 392 }))
    .map((v) => ({ key: v.pubkey, coll: pk(v.data, 296), share: pk(v.data, 360) }))
  const v1ByKey = new Map(v1.map((v) => [v.key, v]))

  const held = []
  const v1Holds = new Map()
  await pool(v2, 3, async (v) => {
    for (const h of await holders(v.share)) {
      if (v1ByKey.has(h.owner)) v1Holds.set(h.owner, { share: v.share, raw: h.raw })
      else if (isWallet(h.owner)) held.push({ kind: 'v2', owner: h.owner, share: v.share, raw: h.raw })
    }
  })

  // Only V1 vaults that moved into a V2 vault can be exited; a V1 share is worth its part of the V2 shares held.
  const migrated = v1.filter((v) => v1Holds.has(v.key))
  const supplies = await accountsMany(migrated.map((v) => v.share), 4)
  migrated.forEach((v, i) => {
    const supply = supplies[i] ? u64(supplies[i].data, 36) : 0n
    const into = v1Holds.get(v.key)
    if (supply > 0n) worth.set(v.share, { mint: worth.get(into.share).mint, per: Number(into.raw) / Number(supply) * worth.get(into.share).per })
  })
  await pool(migrated, 3, async (v) => {
    for (const h of await holders(v.share)) if (isWallet(h.owner)) held.push({ kind: 'v1', owner: h.owner, share: v.share, raw: h.raw })
  })

  // Staking pool: staking mint 40..72. Staking record: pool 8..40, owner 40..72, staked amount 72..80.
  const stakePools = new Map((await scanProgram(STAKE, [memcmp(0, discriminator('StakePool'))], { offset: 0, length: 72 })).map((p) => [p.pubkey, pk(p.data, 40)]))
  for (const r of await scanProgram(STAKE, [memcmp(0, discriminator('StakingRecord'))], { offset: 0, length: 80 })) {
    const share = stakePools.get(pk(r.data, 8))
    const owner = pk(r.data, 40)
    const raw = u64(r.data, 72)
    if (raw > 0n && share && worth.has(share) && isWallet(owner)) held.push({ kind: 'staked', owner, share, raw })
  }
  log(`${ v2.length } V2 vaults, ${ migrated.length } of ${ v1.length } V1 vaults moved to V2, ${ held.length.toLocaleString() } share holdings`)

  // Each holding as { kind, owner, mint, raw } in the token it finally pays out.
  const owed = held.map((h) => ({ kind: h.kind, owner: h.owner, mint: worth.get(h.share).mint, raw: Number(h.raw) * worth.get(h.share).per }))

  // V1 epoch history: ending collateral per share, a u128 at 193 with its decimals at 209. Receipts: vault 8..40,
  // epoch 40..72, amount 72..80 (collateral for deposits, shares for withdrawals).
  const rates = new Map((await scanProgram(V1, [memcmp(0, discriminator('EpochHistory'))], { offset: 0, length: 210 }))
    .map((e) => [e.pubkey, { rate: u128(e.data, 193), dec: BigInt(e.data[209]) }]))
  const receipts = []
  for (const kind of ['deposit', 'withdrawal']) {
    for (const r of await scanProgram(V1, [memcmp(0, discriminator(kind === 'deposit' ? 'DepositReceipt' : 'WithdrawalReceipt'))], { offset: 0, length: 80 })) {
      const vault = v1ByKey.get(pk(r.data, 8))
      const e = rates.get(pk(r.data, 40))
      const amt = u64(r.data, 72)
      if (!vault || !e || e.rate === 0n || amt === 0n) continue
      if (kind === 'withdrawal') receipts.push({ key: r.pubkey, kind, mint: vault.coll, raw: Number(amt * e.rate / 10n ** e.dec) })
      else if (worth.has(vault.share)) receipts.push({ key: r.pubkey, kind, mint: worth.get(vault.share).mint, raw: Number(amt * 10n ** e.dec / e.rate) * worth.get(vault.share).per })
    }
  }

  // Market-making vault: withdrawal account 168..200, collateral mint 264..296. Receipt: vault 8..40, owner 72..104,
  // shares 104..112. Its open receipts are all from one epoch, so they split the withdrawal account by shares.
  const mmVaults = await scanProgram(MM, [memcmp(0, discriminator('VaultAccount'))], { offset: 0, length: 296 })
  const mmPots = await accountsMany(mmVaults.map((v) => pk(v.data, 168)), 4)
  const mmReceipts = (await scanProgram(MM, [memcmp(0, discriminator('WithdrawalReceipt'))], { offset: 0, length: 112 }))
    .map((r) => ({ vault: pk(r.data, 8), owner: pk(r.data, 72), shares: u64(r.data, 104) }))
    .filter((r) => r.shares > 0n)
  mmVaults.forEach((v, i) => {
    const pot = mmPots[i] ? Number(u64(mmPots[i].data, 64)) : 0
    const mine = mmReceipts.filter((r) => r.vault === v.pubkey)
    const total = mine.reduce((s, r) => s + Number(r.shares), 0)
    for (const r of mine) if (pot && isWallet(r.owner)) owed.push({ kind: 'mm', owner: r.owner, mint: pk(v.data, 264), raw: pot * Number(r.shares) / total })
  })

  // American option market: writer mint 40..72, underlying 72..104, quote 104..136, underlying and quote per contract
  // 136..144 and 144..152, expiry 152..160, underlying pool 160..192, quote pool 192..224. After expiry each writer
  // token takes its part of what is left in the pools, but never more than its contract pays: the program pays per
  // contract, and a pool can hold more than its writer tokens can claim (one CRP market does).
  const now = Date.now() / 1000
  const markets = (await scanProgram(AMERICAN, [memcmp(0, discriminator('OptionMarket'))], { offset: 0, length: 224 }))
    .map((m) => ({ writer: pk(m.data, 40), und: pk(m.data, 72), quote: pk(m.data, 104), perUnd: Number(u64(m.data, 136)), perQuote: Number(u64(m.data, 144)), exp: Number(i64(m.data, 152)), undPool: pk(m.data, 160), quotePool: pk(m.data, 192) }))
    .filter((m) => m.exp < now)
  const marketAccs = await accountsMany(markets.flatMap((m) => [m.undPool, m.quotePool, m.writer]), 4)
  const live = markets.map((m, i) => ({ ...m, U: marketAccs[i * 3] ? u64(marketAccs[i * 3].data, 64) : 0n, Q: marketAccs[i * 3 + 1] ? u64(marketAccs[i * 3 + 1].data, 64) : 0n, W: marketAccs[i * 3 + 2] ? u64(marketAccs[i * 3 + 2].data, 36) : 0n }))
    .filter((m) => m.W > 0n && (m.U > 0n || m.Q > 0n))
  await pool(live, 3, async (m) => {
    for (const h of await holders(m.writer)) {
      if (!isWallet(h.owner)) continue
      const part = Number(h.raw) / Number(m.W)
      if (m.U > 0n) owed.push({ kind: 'american', owner: h.owner, mint: m.und, raw: Math.min(Number(m.U) * part, Number(h.raw) * m.perUnd) })
      if (m.Q > 0n) owed.push({ kind: 'american', owner: h.owner, mint: m.quote, raw: Math.min(Number(m.Q) * part, Number(h.raw) * m.perQuote) })
    }
  })
  log(`${ receipts.length } unclaimed V1 receipts, ${ live.length } expired option markets with collateral left`)

  const mints = [...new Set([...owed, ...receipts].map((o) => o.mint))]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  const usd = (o) => o.raw / 10 ** dec[o.mint] * (price[o.mint] || 0)

  // Looking up a receipt's owner takes its history, so only for receipts worth a row.
  const worthIt = receipts.filter((r) => dec[r.mint] != null && usd(r) >= 1)
  const owners = await pool(worthIt, 4, (r) => receiptOwner(r.key))
  worthIt.forEach((r, i) => { if (owners[i] && isWallet(owners[i])) owed.push({ ...r, owner: owners[i] }) })

  const byKey = new Map()
  for (const o of owed) {
    if (dec[o.mint] == null) continue
    const k = `${ o.owner } ${ o.kind } ${ o.mint }`
    const e = byKey.get(k) || { ...o, raw: 0 }
    e.raw += o.raw
    byKey.set(k, e)
  }
  return [...byKey.values()].map((e) => {
    const isSol = e.mint === SOL
    const symbol = isSol ? 'SOL' : sym[e.mint]
    const amount = e.raw / 10 ** dec[e.mint]
    const value = amount * (price[e.mint] || 0)
    return row(e.owner, 'psyoptions', POSITIONS[e.kind](symbol), symbol, amount, value, NOTES[e.kind] || '', value, isSol ? null : e.mint)
  })
}

module.exports = { key: 'psyoptions', scan }
