// Audaces, Bonfida's 2021 perpetual futures on Solana (BTC, ETH and SOL markets), long shut down. USDC left as a free
// balance in a trading account still comes back to the account's owner (WithdrawBudget), paid from that market's own
// vault while it lasts. The SOL market's vault holds far less than its accounts show, so those are counted in part.
const { programAccounts, accounts, memcmp, pk, u64 } = require('../lib/rpc')
const { prices } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = 'perpke6JybKfRDitCmnazpCrGN5JRApxxukhA9Js6E6'
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'

const scan = async (log) => {
  // Accounts start with their kind: 1 market, 2 trading account. Market: symbol 3..35, vault 99..131. Trading account:
  // owner 2..34, market 35..67, USDC balance 67..75.
  const markets = new Map((await programAccounts(PROGRAM, [memcmp(0, [1])], { offset: 0, length: 131 }))
    .map((m) => [m.pubkey, { symbol: m.data.subarray(3, 35).toString().replace(/\0/g, ''), vault: pk(m.data, 99), owed: 0n }]))
  const balances = (await programAccounts(PROGRAM, [memcmp(0, [2])], { offset: 0, length: 75 }))
    .map((a) => ({ owner: pk(a.data, 2), market: markets.get(pk(a.data, 35)), raw: u64(a.data, 67) }))
    .filter((a) => a.raw > 0n && a.market)
  for (const b of balances) b.market.owed += b.raw
  const list = [...markets.values()]
  const held = await accounts(list.map((m) => m.vault))
  list.forEach((m, i) => {
    m.held = held[i] ? Number(u64(held[i].data, 64)) : 0
    m.share = m.owed ? Math.min(1, m.held / Number(m.owed)) : 0
  })
  log(list.filter((m) => m.owed).map((m) => `${ m.symbol }: owes ${ Math.round(Number(m.owed) / 1e6).toLocaleString() } USDC, holds ${ Math.round(m.held / 1e6).toLocaleString() }`).join('; '))

  const usdc = (await prices([USDC]))[USDC] || 1
  return balances.filter((b) => isWallet(b.owner)).map((b) => {
    const amount = Number(b.raw) / 1e6
    return row(b.owner, 'audaces', `Audaces ${ b.market.symbol } perps account balance`, 'USDC', amount, amount * usdc, '', amount * usdc * b.market.share, USDC)
  })
}

module.exports = { key: 'audaces', scan }
