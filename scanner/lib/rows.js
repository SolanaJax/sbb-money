// What every source returns: rows of money a wallet can take back, in the site's own row shape once indexed:
// [protocol, position, token, amount, value on paper (USD), note, can come back (USD)].
const { PublicKey } = require('@solana/web3.js')

// Only keys on the ed25519 curve can sign, so only they are people's wallets. Program-owned addresses (PDAs) are
// left out: nobody can search for them, and only their program can move what they hold.
const isWallet = (address) => {
  try {
    return PublicKey.isOnCurve(new PublicKey(address).toBytes())
  } catch (e) {
    return false
  }
}

// `mint` (for token rows) lets the index cap a thin token at what its market can take; it is not shown.
const row = (owner, protocol, position, token, amount, value, note = '', backed = value, mint = null) => ({ owner, protocol, position, token, amount, value, note, backed, mint })

// Adds up rent-style deposits per wallet: Map(owner -> { n, lamports }) into one row per wallet.
const tally = () => {
  const byOwner = new Map()
  return {
    add: (owner, lamports, n = 1) => {
      const o = byOwner.get(owner) || { n: 0, lamports: 0 }
      o.n += n
      o.lamports += lamports
      byOwner.set(owner, o)
    },
    entries: () => [...byOwner.entries()],
    size: () => byOwner.size
  }
}

const plural = (n, one, many) => `${ n.toLocaleString('en-US') } ${ n === 1 ? one : many }`
const shortMint = (m) => `${ m.slice(0, 4) }…${ m.slice(-4) }`

module.exports = { isWallet, row, tally, plural, shortMint }
