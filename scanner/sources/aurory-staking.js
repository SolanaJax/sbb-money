// AURY staked in Aurory's open staking pool: staking AURY mints xAURY into the wallet, and unstaking burns it for its
// share of the pool, which grows as rewards are paid in (about 1.53 AURY per xAURY in November 2026). Wallets show
// xAURY with no price, so it is easy to forget. Aurory is live, so only xAURY accounts with no transaction for a year
// count. Simulated unstakes paid out exactly the pool share (November 2026).
const { scanProgram, accounts, lastActivity, memcmp, pk, u64 } = require('../lib/rpc')
const { prices } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const AURY = 'AURYydfxJib1ZkTir1Jn1J9ECYUtjb6rKQVmtYaixWPP'
const XAURY = 'xAURp5XmAG7772mfkSy6vRAjGK9JofYjc3dmQDWdVDP'
// The pool's AURY, a token account owned by itself (PDA of the staking program STkwf3sb… on the AURY mint).
const VAULT = 'FysGks3izhgVhrUkub9QQWCTEVAdhkZKYSNK2F25maGD'
const IDLE_DAYS = 365

const scan = async (log) => {
  const [vault, mint] = await accounts([VAULT, XAURY])
  const rate = Number(u64(vault.data, 64)) / Number(u64(mint.data, 36))
  const price = (await prices([AURY]))[AURY]
  // Token account: owner at 32, amount at 64. Both AURY and xAURY have 9 decimals.
  const held = (await scanProgram(TOKEN, [{ dataSize: 165 }, memcmp(0, XAURY)], { offset: 32, length: 40 }))
    .map((a) => ({ account: a.pubkey, owner: pk(a.data, 0), aury: (Number(u64(a.data, 32)) / 1e9) * rate }))
    .filter((a) => isWallet(a.owner) && a.owner !== '11111111111111111111111111111111' && a.aury * price >= 1)
  const last = await lastActivity(held.map((a) => a.account))
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  const byOwner = new Map()
  for (const a of held) if (last.get(a.account) < cutoff) byOwner.set(a.owner, (byOwner.get(a.owner) || 0) + a.aury)
  log(`${ held.length.toLocaleString() } xAURY accounts worth $1 or more, ${ byOwner.size.toLocaleString() } wallets idle for a year (${ rate.toFixed(4) } AURY per xAURY)`)
  return [...byOwner.entries()].map(([owner, aury]) => row(owner, 'aurory-staking', 'Staked AURY (held as xAURY)', 'AURY', aury, aury * price,
    'Your xAURY unstakes for this much AURY, rewards included.', aury * price, AURY))
}

module.exports = { key: 'aurory-staking', scan }
