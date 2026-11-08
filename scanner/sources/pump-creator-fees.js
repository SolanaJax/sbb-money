// pump.fun creator fees nobody collected. Since May 12, 2025 every trade of a pump.fun coin pays a cut to the wallet
// set as its creator: while the coin is on its bonding curve into the creator's vault in the pump program (PDA
// ['creator-vault', creator], SOL, or its token account for coins priced in another token), and once the coin has moved
// to PumpSwap into a token account of the creator's PumpSwap vault (PDA ['creator_vault', creator]). Anyone can pay
// either out to the creator ("collect_creator_fee_v2", "collect_coin_creator_fee"; the creator's pump.fun profile does
// both). A coin with fee sharing has a sharing config as its creator, whose vaults are paid out to its shareholders by
// their share ("transfer_creator_fees_to_pump_v2", then "distribute_creator_fees_v2"), so each is counted for its share.
// Counted: wallets with no transaction for a year, so they claimed nothing for a year (a claim always names the
// wallet). The bonding curve scan (every pump.fun coin) and the wallet lookups take about two hours and are saved as
// they go, in the system's temp folder, so a rerun the same day after a crash picks up where it stopped.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { PublicKey } = require('@solana/web3.js')
const { rpc, scanProgram, accountsMany, memcmp, pk, u64, pool } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols, solPrice, SOL } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PUMP = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P')
const AMM = new PublicKey('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA')
const FEES = 'pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ'
const ATA = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const NONE = '11111111111111111111111111111111'
const NOBODY = new Set([NONE, '1nc1nerator11111111111111111111111111111111'])
// A creator vault stays rent-exempt for 0 bytes when paid out.
const VAULT_RENT = 890880
// Vaults under 0.001 SOL are not kept: millions of them, and worth under a dime.
const MIN_LAMPORTS = 1e6
const IDLE_DAYS = 365
// One folder a day, so a rerun on another day starts fresh.
const CACHE = path.join(os.tmpdir(), `pump-creator-fees-${ new Date().toISOString().slice(0, 10) }`)

const pda = (seed, key, program) => PublicKey.findProgramAddressSync([Buffer.from(seed), new PublicKey(key).toBuffer()], program)[0]
const ataOf = (owner, mint, program) => PublicKey.findProgramAddressSync([owner.toBuffer(), new PublicKey(program).toBuffer(), new PublicKey(mint).toBuffer()], ATA)[0].toBase58()
const pumpVault = (creator) => pda('creator-vault', creator, PUMP)
const swapVault = (creator) => pda('creator_vault', creator, AMM)
const cacheFile = (name) => path.join(CACHE, name)
const lines = (name) => (fs.existsSync(cacheFile(name)) ? fs.readFileSync(cacheFile(name), 'utf8').split('\n').filter(Boolean).map((l) => l.split(' ')) : [])

// Every bonding curve's creator and quote mint, a page (10,000 accounts) at a time, the next page fetched while the
// last one's vaults are looked up. Vaults holding 0.001 SOL or more go to vaults.txt as "creator lamports" and coins
// priced in another token to quoted.txt as "creator mint"; the page cursor is kept in curves.json.
const scanCurves = async (log) => {
  const state = fs.existsSync(cacheFile('curves.json')) ? JSON.parse(fs.readFileSync(cacheFile('curves.json'), 'utf8')) : { cursor: null, pages: 0, done: false }
  if (state.done) return
  const seen = new Set()
  const fetchPage = (cursor) => rpc('getProgramAccountsV2', [PUMP.toBase58(), { encoding: 'base64', dataSlice: { offset: 49, length: 66 }, filters: [memcmp(0, discriminator('BondingCurve'))], limit: 10000, ...(cursor ? { paginationKey: cursor } : {}) }])
  let next = fetchPage(state.cursor)
  while (next) {
    const r = await next
    next = r.paginationKey ? fetchPage(r.paginationKey) : null
    // BondingCurve from 49: creator 49..81, then (curves of 115 bytes or more) the quote mint 83..115.
    const fresh = []
    const quoted = []
    for (const a of r.accounts) {
      const d = Buffer.from(a.account.data[0], 'base64')
      if (d.length < 32) continue
      const key = d.subarray(0, 32).toString('latin1')
      const creator = pk(d, 0)
      if (creator === NONE) continue
      if (d.length >= 66 && pk(d, 34) !== NONE && pk(d, 34) !== SOL) quoted.push(`${ creator } ${ pk(d, 34) }`)
      if (seen.has(key)) continue
      seen.add(key)
      fresh.push(creator)
    }
    const batches = []
    for (let i = 0; i < fresh.length; i += 100) batches.push(fresh.slice(i, i + 100))
    const held = (await pool(batches, 4, async (b) => {
      const got = await rpc('getMultipleAccounts', [b.map((c) => pumpVault(c).toBase58()), { encoding: 'base64', dataSlice: { offset: 0, length: 0 } }])
      return b.map((c, i) => [c, got.value[i] ? got.value[i].lamports - VAULT_RENT : 0]).filter(([, l]) => l >= MIN_LAMPORTS)
    })).flat()
    if (held.length) fs.appendFileSync(cacheFile('vaults.txt'), held.map(([c, l]) => `${ c } ${ l }\n`).join(''))
    if (quoted.length) fs.appendFileSync(cacheFile('quoted.txt'), quoted.join('\n') + '\n')
    state.cursor = r.paginationKey || null
    state.pages++
    state.done = !r.paginationKey
    fs.writeFileSync(cacheFile('curves.json'), JSON.stringify(state))
    if (state.pages % 100 === 0) log(`bonding curves: ${ state.pages.toLocaleString() } pages`)
  }
}

// When each wallet last had a transaction (0 for never, null when the lookup failed), saved to last.txt as it goes.
const lastTx = async (wallets, log) => {
  const known = new Map(lines('last.txt').map(([w, t]) => [w, Number(t)]))
  const todo = wallets.filter((w) => !known.has(w))
  for (let i = 0; i < todo.length; i += 2000) {
    const chunk = todo.slice(i, i + 2000)
    const times = await pool(chunk, 8, (w) => rpc('getSignaturesForAddress', [w, { limit: 1 }]).then((s) => (s[0] ? s[0].blockTime || 0 : 0), () => null))
    const ok = chunk.map((w, j) => [w, times[j]]).filter(([, t]) => t !== null)
    for (const [w, t] of ok) known.set(w, t)
    if (ok.length) fs.appendFileSync(cacheFile('last.txt'), ok.map(([w, t]) => `${ w } ${ t }\n`).join(''))
    if ((i / 2000) % 10 === 0) log(`last transactions: ${ Math.min(i + 2000, todo.length).toLocaleString() } of ${ todo.length.toLocaleString() }`)
  }
  return known
}

const scan = async (log) => {
  fs.mkdirSync(CACHE, { recursive: true })
  // PumpSwap pools: quote mint 75..107, coin creator 211..243 (unset for pools not made by pump.fun).
  if (!fs.existsSync(cacheFile('pools.txt'))) {
    const pools = await scanProgram(AMM.toBase58(), [memcmp(0, discriminator('Pool'))], { offset: 75, length: 168 })
    const pairs = new Set(pools.filter((p) => p.data.length === 168 && pk(p.data, 136) !== NONE).map((p) => `${ pk(p.data, 136) } ${ pk(p.data, 0) }`))
    fs.writeFileSync(cacheFile('pools.txt'), [...pairs].join('\n') + '\n')
  }
  const poolPairs = lines('pools.txt')
  log(`${ poolPairs.length.toLocaleString() } PumpSwap creator vaults`)
  await scanCurves(log)
  const solVaults = new Map(lines('vaults.txt').map(([c, l]) => [c, Number(l)]))
  const quotedPairs = [...new Set(lines('quoted.txt').map(([c, m]) => `${ c } ${ m }`))].map((p) => p.split(' '))
  log(`${ solVaults.size.toLocaleString() } bonding curve creator vaults holding SOL, ${ quotedPairs.length.toLocaleString() } creators of coins priced in other tokens`)

  // Token vaults: the PumpSwap vault's account for each pool's quote mint, and the pump vault's for other quotes.
  const mints = [...new Set([...poolPairs, ...quotedPairs].map(([, m]) => m))]
  const mintAccounts = await accountsMany(mints, 4)
  const programOf = new Map(mints.map((m, i) => [m, mintAccounts[i] && mintAccounts[i].owner]))
  const tokenVaults = [
    ...poolPairs.map(([c, m]) => ({ creator: c, mint: m, vault: programOf.get(m) && ataOf(swapVault(c), m, programOf.get(m)) })),
    ...quotedPairs.map(([c, m]) => ({ creator: c, mint: m, vault: programOf.get(m) && ataOf(pumpVault(c), m, programOf.get(m)) }))
  ].filter((v) => v.vault)
  const got = await accountsMany(tokenVaults.map((v) => v.vault), 4)
  tokenVaults.forEach((v, i) => { v.raw = got[i] && got[i].data.length >= 72 ? u64(got[i].data, 64) : 0n })
  const heldTokens = tokenVaults.filter((v) => v.raw > 0n)
  log(`${ heldTokens.length.toLocaleString() } token vaults holding fees`)

  // What each creator can collect, by mint (SOL vaults counted as wrapped SOL), and to which wallets it goes.
  const owed = [...[...solVaults].map(([c, l]) => ({ creator: c, mint: SOL, raw: BigInt(l) })), ...heldTokens]
  const byWallet = new Map()
  const credit = (wallet, mint, raw, shared) => {
    if (NOBODY.has(wallet)) return
    const k = `${ wallet } ${ mint }`
    const e = byWallet.get(k) || { wallet, mint, raw: 0n, shared: false }
    e.raw += raw
    e.shared ||= shared
    byWallet.set(k, e)
  }
  const toConfigs = new Map()
  for (const e of owed) {
    if (isWallet(e.creator)) credit(e.creator, e.mint, e.raw, false)
    else toConfigs.set(e.creator, [...(toConfigs.get(e.creator) || []), e])
  }
  // Creators that are fee sharing configs (owned by the pump fees program): status 10 (1 = active), shareholders from
  // 76 (u32 count, then a 32-byte address and a u16 share in basis points each).
  const configKeys = [...toConfigs.keys()]
  const configAccounts = await accountsMany(configKeys, 4)
  let configs = 0
  configKeys.forEach((c, i) => {
    const a = configAccounts[i]
    if (!a || a.owner !== FEES || !a.data.subarray(0, 8).equals(discriminator('SharingConfig')) || a.data[10] !== 1) return
    configs++
    for (let j = 0; j < a.data.readUInt32LE(76); j++) {
      const holder = pk(a.data, 80 + j * 34)
      const bps = BigInt(a.data.readUInt16LE(112 + j * 34))
      if (isWallet(holder)) for (const e of toConfigs.get(c)) credit(holder, e.mint, e.raw * bps / 10000n, true)
    }
  })
  log(`${ configs.toLocaleString() } fee sharing configs holding fees; ${ new Set([...byWallet.values()].map((e) => e.wallet)).size.toLocaleString() } wallets owed fees`)

  const allMints = [...new Set([...byWallet.values()].map((e) => e.mint))]
  const [price, dec, sym] = await Promise.all([prices(allMints), decimals(allMints), symbols(allMints)])
  const worth = (e) => (price[e.mint] && dec[e.mint] != null ? Number(e.raw) / 10 ** dec[e.mint] * price[e.mint] : 0)
  const total = new Map()
  for (const e of byWallet.values()) total.set(e.wallet, (total.get(e.wallet) || 0) + worth(e))
  const wallets = [...total.keys()].filter((w) => total.get(w) >= 1)
  log(`${ wallets.length.toLocaleString() } wallets owed $1 or more; checking when each last had a transaction`)
  const last = await lastTx(wallets, log)
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  const idle = new Set(wallets.filter((w) => last.has(w) && last.get(w) < cutoff))
  log(`${ idle.size.toLocaleString() } of them with no transaction for a year`)

  const sol = await solPrice()
  return [...byWallet.values()].filter((e) => idle.has(e.wallet) && worth(e) > 0).map((e) => {
    const amount = Number(e.raw) / 10 ** dec[e.mint]
    const token = e.mint === SOL ? 'SOL' : sym[e.mint]
    return row(e.wallet, 'pump-creator-fees', `pump.fun creator fees in ${ token }`, token, amount, amount * (e.mint === SOL ? sol : price[e.mint]),
      e.shared
        ? 'Trading fees from pump.fun coins this wallet created or shares the fees of, never collected. Collecting pays them to the wallet.'
        : 'Trading fees from pump.fun coins this wallet created, never collected. Collecting pays them to the wallet.',
      amount * (e.mint === SOL ? sol : price[e.mint]), e.mint === SOL ? null : e.mint)
  })
}

module.exports = { key: 'pump-creator-fees', scan }
