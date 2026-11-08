// Ships staked in Star Atlas SCORE, the 2021-22 fleet staking that paid ATLAS for keeping ships supplied. Most fleets
// ran dry long ago and still sit in SCORE's escrows. The owner takes them back with "withdraw fuel", "withdraw food"
// and "withdraw arms" (all three are needed first, even when empty) and then "withdraw ships", which also pays the
// ATLAS earned. A ship whose health ran out first burns toolkits (TOOL) from the owner, so it needs some bought (about
// 16 cents' worth for one 3-ship fleet tested). Simulated for real owners: every ship came back, plus the ATLAS,
// except fleets needing toolkits the owner did not have (November 2026). Ships are tokens with no Jupiter price, so
// they are valued at the best bid on Star Atlas's Galactic Marketplace, and capped at what all the bids for that ship
// could take if every staked ship were sold (most ships have far more staked than bid for). The ATLAS rewards (a few
// cents per fleet) and leftover resources are not counted. Only fleets with no transaction for a year count.
const { scanProgram, lastActivity, memcmp, pk, u64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals } = require('../lib/prices')
const { isWallet, row, plural } = require('../lib/rows')

const SCORE = 'FLEET1qqzpexyaDpqb2DGsSzE2sDCizewCg9WjrA6DBW'
const MARKETPLACE = 'traderDnaR5w6Tcoi3NFm53i48FTDNbGjBSZwWXDRrg'
const IDLE_DAYS = 365
const BUY = 0
// Fleets worth less than this (USD, after the cap) are left out before the activity check, which costs a lookup each.
const MIN_FLEET_USD = 0.05

// Open buy orders per ship mint, best first: [[USD per ship, ships wanted]].
const bids = async () => {
  // OrderAccount: currency mint 40, asset mint 72, side 168, price (currency raw units per asset) 169, remaining 185.
  const orders = (await scanProgram(MARKETPLACE, [memcmp(0, discriminator('OrderAccount'))], { offset: 0, length: 193 }))
    .map((a) => ({ currency: pk(a.data, 40), asset: pk(a.data, 72), side: a.data[168], price: Number(u64(a.data, 169)), left: Number(u64(a.data, 185)) }))
    .filter((o) => o.side === BUY && o.left > 0)
  const currencies = [...new Set(orders.map((o) => o.currency))]
  const [price, dec] = await Promise.all([prices(currencies), decimals(currencies)])
  const book = new Map()
  for (const o of orders) {
    if (!price[o.currency] || dec[o.currency] == null) continue
    book.set(o.asset, [...(book.get(o.asset) || []), [(o.price / 10 ** dec[o.currency]) * price[o.currency], o.left]])
  }
  for (const list of book.values()) list.sort((a, b) => b[0] - a[0])
  return book
}

const scan = async (log) => {
  // ShipStaking: owner 8, ship mint 41, ships in escrow 73.
  const fleets = (await scanProgram(SCORE, [memcmp(0, discriminator('ShipStaking'))], { offset: 0, length: 81 }))
    .map((a) => ({ account: a.pubkey, owner: pk(a.data, 8), ship: pk(a.data, 41), ships: Number(u64(a.data, 73)) }))
    .filter((f) => f.ships > 0 && isWallet(f.owner) && f.owner !== '11111111111111111111111111111111')
  const book = await bids()
  // Per ship mint: the best bid, and what selling every staked ship into the bids would fetch, per ship.
  const staked = new Map()
  for (const f of fleets) staked.set(f.ship, (staked.get(f.ship) || 0) + f.ships)
  const worth = new Map([...staked.entries()].map(([ship, total]) => {
    let left = total
    let usd = 0
    for (const [price, n] of book.get(ship) || []) {
      const take = Math.min(left, n)
      usd += take * price
      left -= take
      if (!left) break
    }
    return [ship, { best: (book.get(ship) || [[0]])[0][0], capped: usd / total }]
  }))
  const priced = fleets.filter((f) => f.ships * worth.get(f.ship).capped >= MIN_FLEET_USD)
  const last = await lastActivity(priced.map((f) => f.account))
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  const byOwner = new Map()
  for (const f of priced) {
    if (last.get(f.account) >= cutoff) continue
    const o = byOwner.get(f.owner) || { ships: 0, value: 0, backed: 0 }
    o.ships += f.ships
    o.value += f.ships * worth.get(f.ship).best
    o.backed += f.ships * worth.get(f.ship).capped
    byOwner.set(f.owner, o)
  }
  log(`${ fleets.length.toLocaleString() } fleets holding ${ [...staked.values()].reduce((s, n) => s + n, 0).toLocaleString() } ships, ${ priced.length.toLocaleString() } worth checking, ${ byOwner.size.toLocaleString() } wallets idle for a year`)
  return [...byOwner.entries()].map(([owner, o]) => row(owner, 'star-atlas-score', `${ plural(o.ships, 'ship', 'ships') } staked in Star Atlas SCORE`, 'Star Atlas ships', o.ships, o.value,
    // Starts like the index's own cap note, so v2's banner says the gap is thin trading, not lending.
    'Little traded: counted only up to what the marketplace bids can take.', o.backed))
}

module.exports = { key: 'star-atlas-score', scan }
