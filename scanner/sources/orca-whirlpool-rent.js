// Orca Whirlpool liquidity positions with nothing left in them: no liquidity, and no fees or rewards owed. Each holds
// rent in the position account and in the token account of its position NFT, and newer positions (Token-2022 NFTs)
// in the NFT's mint too: about 0.0044 SOL a position, 0.010 for newer ones. Closing it ("close_position") pays all of
// that back to whoever holds the NFT. Counted: positions whose NFT a wallet holds, with no transaction for a year.
// Positions in a position bundle are left out.
const { PublicKey } = require('@solana/web3.js')
const { scanProgram, rpc, pool, accountsMany, memcmp, pk, u64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { solPrice } = require('../lib/prices')
const { isWallet, row, tally, plural } = require('../lib/rows')

const PROGRAM = 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc'
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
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

// Whoever holds a position NFT owns the position: the holder's token account has the owner at 32..64.
const nftOwner = async (mint) => {
  const r = await rpc('getTokenLargestAccounts', [mint])
  const holder = r.value.find((x) => x.amount === '1')
  const a = holder && (await rpc('getAccountInfo', [holder.address, { encoding: 'base64', dataSlice: { offset: 32, length: 32 } }]))
  return a && a.value ? pk(Buffer.from(a.value.data[0], 'base64'), 0) : null
}

const scan = async (log) => {
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  const program = new PublicKey(PROGRAM)
  // Position, sliced from 40: NFT mint 0..32, liquidity 32..48, fees owed 72..80 and 96..104, rewards owed at 120,
  // 144 and 168.
  const empty = []
  let seen = 0
  await scanProgram(PROGRAM, [memcmp(0, discriminator('Position'))], { offset: 40, length: 176 }, (page) => {
    for (const a of page) {
      const d = a.data
      seen++
      if (!d.subarray(32, 48).every((b) => b === 0) || [72, 96, 120, 144, 168].some((o) => u64(d, o) > 0n)) continue
      const mint = pk(d, 0)
      // A position of its own sits at the PDA of its NFT; one in a bundle does not.
      if (PublicKey.findProgramAddressSync([Buffer.from('position'), new PublicKey(mint).toBuffer()], program)[0].toBase58() !== a.pubkey) continue
      empty.push({ pubkey: a.pubkey, mint, lamports: a.lamports })
    }
  })
  log(`${ seen.toLocaleString() } positions, ${ empty.length.toLocaleString() } empty; checking their transactions`)
  const mintOf = new Map(empty.map((p) => [p.pubkey, p.mint]))
  const { last, mass } = await lastReal(empty.map((p) => p.pubkey), 3, (a) => nftOwner(mintOf.get(a)))
  log(`ignoring mass-call days: ${ [...mass].map((d) => new Date(d * 86400e3).toISOString().slice(0, 10)).join(', ') || 'none' }`)
  const idle = empty.filter((p) => last.get(p.pubkey) !== null && last.get(p.pubkey) < cutoff)
  // Whoever holds the NFT owns the position. Its token account: owner 32..64, amount 64..72.
  const holders = await pool(idle, 4, (p) => rpc('getTokenLargestAccounts', [p.mint]).then((r) => (r.value.find((x) => x.amount === '1') || {}).address, () => undefined))
  const held = idle.map((p, i) => ({ ...p, holder: holders[i] })).filter((p) => p.holder)
  const [tokenAccounts, mints] = await Promise.all([accountsMany(held.map((p) => p.holder), 4), accountsMany(held.map((p) => p.mint), 4)])
  const t = tally()
  held.forEach((p, i) => {
    const ta = tokenAccounts[i]
    const mint = mints[i]
    if (!ta || !mint || u64(ta.data, 64) !== 1n || !isWallet(pk(ta.data, 32))) return
    t.add(pk(ta.data, 32), p.lamports + ta.lamports + (mint.owner === TOKEN_2022 ? mint.lamports : 0))
  })
  log(`${ idle.length.toLocaleString() } idle for a year, ${ held.length.toLocaleString() } with their NFT still held, ${ t.size().toLocaleString() } wallets`)
  const sol = await solPrice()
  return t.entries().map(([owner, { n, lamports }]) => row(owner, 'orca-whirlpool-rent',
    plural(n, 'empty Orca position', 'empty Orca positions'), 'SOL', lamports / 1e9, (lamports / 1e9) * sol,
    'Rent held by Orca liquidity positions this wallet emptied but never closed. Closing them pays it back.'))
}

module.exports = { key: 'orca-whirlpool-rent', scan }
