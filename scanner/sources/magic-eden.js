// SOL in Magic Eden's bidding escrow (Magic Eden v2, its own marketplace program). Bidding on an NFT puts SOL into an
// escrow account in the bidder's name, and it stays there after the bid is cancelled or expires until the bidder
// withdraws it. Found through the bid records of every wallet that ever bid, so a wallet whose bid records are all
// closed is missed here (the site's live check still finds it when searched).
const { PublicKey } = require('@solana/web3.js')
const { scanProgram, accountsMany, memcmp, pk } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { solPrice } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = 'M2mx93ekt1fmXSVkTrUL9xVFHkmME8HTUi5Cyc5aF7K'
const HOUSE = 'E8cU1WiRWjanGxmn96ewBgk9vPTcL6AEZ1t6F6fkgUWe'

const escrowOf = (buyer) => PublicKey.findProgramAddressSync([Buffer.from('m2'), new PublicKey(HOUSE).toBuffer(), new PublicKey(buyer).toBuffer()], new PublicKey(PROGRAM))[0].toBase58()

const scan = async (log) => {
  const buyers = new Set()
  for (const type of ['BuyerTradeState', 'BuyerTradeStateV2']) {
    // Bid record: auction house 8..40, buyer 40..72.
    await scanProgram(PROGRAM, [memcmp(0, discriminator(type)), memcmp(8, HOUSE)], { offset: 40, length: 32 }, (page) => {
      for (const b of page) buyers.add(pk(b.data, 0))
    })
  }
  const list = [...buyers].filter(isWallet)
  log(`${ list.length.toLocaleString() } wallets that bid; reading their escrows`)
  const escrows = await accountsMany(list.map(escrowOf), 8)
  const sol = await solPrice()
  const rows = []
  list.forEach((buyer, i) => {
    const lamports = escrows[i] ? escrows[i].lamports : 0
    if (lamports > 0) rows.push(row(buyer, 'magic-eden', 'SOL in Magic Eden bidding escrow', 'SOL', lamports / 1e9, (lamports / 1e9) * sol))
  })
  log(`${ rows.length.toLocaleString() } escrows holding SOL`)
  return rows
}

module.exports = { key: 'magic-eden', scan }
