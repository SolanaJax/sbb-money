// SOL in Magic Eden's NFT pools (its AMM, the MMM program): a pool's owner puts SOL in the pool's escrow to buy NFTs,
// and it stays there until the pool fills or the owner withdraws it. Magic Eden is
// live, so only pools with no transaction for a year count. Withdrawing ("sol withdraw buy") needs Magic Eden's
// co-signature as well as the owner's, so it is done on Magic Eden's site; simulated full withdrawals paid out every
// lamport (November 2026).
const { PublicKey } = require('@solana/web3.js')
const { scanProgram, accountsMany, lastActivity, memcmp, pk } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { solPrice } = require('../lib/prices')
const { isWallet, row, tally, plural } = require('../lib/rows')

const PROGRAM = new PublicKey('mmm3XBJg5gk8XJxEKBvdgptZz6SgK4tXvn36sodowMc')
const IDLE_DAYS = 365
// Escrows under this are left out before the activity check, which costs a lookup per pool.
const MIN_LAMPORTS = 5e6

const escrowOf = (pool) => PublicKey.findProgramAddressSync([Buffer.from('mmm_buyside_sol_escrow_account'), new PublicKey(pool).toBuffer()], PROGRAM)[0].toBase58()

const scan = async (log) => {
  // Pool: expiry 27..35 (unix seconds, 0 for none), owner at 121. Jupiter's portfolio shows pools that have not
  // expired, not expired ones (checked on sample wallets, 2026-11-06), so they get rows of their own.
  const now = Date.now() / 1000
  const pools = (await scanProgram(PROGRAM.toBase58(), [memcmp(0, discriminator('Pool'))], { offset: 27, length: 126 }))
    .map((a) => {
      const expiry = Number(a.data.readBigInt64LE(0))
      return { pool: a.pubkey, owner: pk(a.data, 94), expired: expiry > 0 && expiry < now }
    })
    .filter((p) => isWallet(p.owner) && p.owner !== '11111111111111111111111111111111')
  const escrows = await accountsMany(pools.map((p) => escrowOf(p.pool)), 4)
  const held = pools.map((p, i) => ({ ...p, lamports: escrows[i] ? escrows[i].lamports : 0 })).filter((p) => p.lamports >= MIN_LAMPORTS)
  const last = await lastActivity(held.map((p) => p.pool))
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  const idle = held.filter((p) => last.get(p.pool) < cutoff)
  log(`${ pools.length.toLocaleString() } pools, ${ held.length.toLocaleString() } holding SOL, ${ idle.length.toLocaleString() } idle for a year`)
  const sol = await solPrice()
  return [false, true].flatMap((expired) => {
    const t = tally()
    for (const p of idle) if (p.expired === expired) t.add(p.owner, p.lamports)
    const kind = expired ? ['expired Magic Eden pool', 'expired Magic Eden pools'] : ['Magic Eden pool', 'Magic Eden pools']
    return t.entries().map(([owner, { n, lamports }]) => row(owner, 'magic-eden-pools', `SOL in ${ plural(n, ...kind) } idle for over a year`, 'SOL', lamports / 1e9, (lamports / 1e9) * sol,
      'Withdraw it on Magic Eden: the pool needs Magic Eden\'s co-signature.'))
  })
}

module.exports = { key: 'magic-eden-pools', scan }
