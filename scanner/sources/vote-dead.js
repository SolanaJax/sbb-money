// Vote accounts of validators that stopped running. Commission piles up in the vote account, and its withdraw
// authority can take it all out (closing the account) once it has stopped voting. Counted: no vote for 30+ days, and
// not on the network's list of current validators.
const { rpc } = require('../lib/rpc')
const { solPrice } = require('../lib/prices')
const { isWallet, row, tally, plural } = require('../lib/rows')

const DAYS = 30

const scan = async (log) => {
  const all = await rpc('getProgramAccounts', ['Vote111111111111111111111111111111111111111', { encoding: 'jsonParsed' }])
  const live = new Set((await rpc('getVoteAccounts')).current.map((v) => v.votePubkey))
  const cutoff = Date.now() / 1000 - DAYS * 86400
  const t = tally()
  for (const a of all) {
    const info = a.account.data.parsed && a.account.data.parsed.info
    if (!info) continue
    const last = info.lastTimestamp ? info.lastTimestamp.timestamp : 0
    if (last > cutoff || live.has(a.pubkey)) continue
    t.add(info.authorizedWithdrawer, a.account.lamports)
  }
  log(`${ all.length.toLocaleString() } vote accounts, ${ t.size().toLocaleString() } withdraw authorities of stopped ones`)
  const sol = await solPrice()
  return t.entries().filter(([owner, { lamports }]) => isWallet(owner) && lamports > 0).map(([owner, { n, lamports }]) => row(owner, 'vote-dead',
    plural(n, 'vote account of a stopped validator', 'vote accounts of stopped validators'), 'SOL', lamports / 1e9, (lamports / 1e9) * sol,
    `No vote in ${ DAYS }+ days. The withdraw authority can take out everything in it, closing the account.`))
}

module.exports = { key: 'vote-dead', scan }
