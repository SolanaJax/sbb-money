// SOL in Hyperspace's bidding escrow (Hyperspace was a Solana NFT marketplace with its own copy of Auction House; its
// site now redirects elsewhere). Bidding puts SOL in an escrow in the bidder's name, and it stays there after the bid
// ends until the bidder withdraws it ("withdraw"), which needs only the bidder's signature. Found through the bid and
// listing records of every wallet that still has one, so a wallet whose records are all closed is missed. Simulated
// full withdrawals paid out every lamport (November 2026).
const { PublicKey } = require('@solana/web3.js')
const { scanProgram, accountsMany, memcmp, pk } = require('../lib/rpc')
const { solPrice } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = new PublicKey('HYPERfwdTjyJ2SCaKHmpF2MtrXqWxrsotYDsTrshHWq8')
const CONFIG = new PublicKey('5pdaXth4ijgDCeYDKgSx3jAbN7m8h4gy1LRCErAAN1LM')
// Trade state: wallet at 16. Collection bid trade state: wallet at 8.
const RECORDS = [['1298fa178a575501', 16], ['582d4974aea5e752', 8]]

const escrowOf = (wallet) => PublicKey.findProgramAddressSync([Buffer.from('hyperspace'), CONFIG.toBuffer(), new PublicKey(wallet).toBuffer()], PROGRAM)[0].toBase58()

const scan = async (log) => {
  const wallets = new Set()
  for (const [disc, at] of RECORDS) {
    for (const a of await scanProgram(PROGRAM.toBase58(), [memcmp(0, Buffer.from(disc, 'hex'))], { offset: at, length: 32 })) wallets.add(pk(a.data, 0))
  }
  const list = [...wallets].filter((w) => isWallet(w) && w !== '11111111111111111111111111111111')
  const escrows = await accountsMany(list.map(escrowOf), 4)
  const sol = await solPrice()
  const rows = []
  list.forEach((wallet, i) => {
    const lamports = escrows[i] ? escrows[i].lamports : 0
    if (lamports > 0) rows.push(row(wallet, 'hyperspace', 'SOL in Hyperspace bidding escrow', 'SOL', lamports / 1e9, (lamports / 1e9) * sol))
  })
  log(`${ list.length.toLocaleString() } wallets with bid or listing records, ${ rows.length.toLocaleString() } escrows holding SOL`)
  return rows
}

module.exports = { key: 'hyperspace', scan }
