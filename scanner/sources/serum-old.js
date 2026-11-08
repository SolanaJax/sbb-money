// Serum's first DEX programs (v1 and v2, 2020, before Serum v3): tokens from trades never settled back to the
// wallet. Both programs are frozen (old loader, nobody can change them) and "settle funds" still pays out. They have
// no instruction to close a trading account, so its deposit cannot come back and is not counted. Tokens still inside
// open orders are left out too: cancelling on these programs needs a crank, so only the free part is sure.
const { scanProgram, accounts, memcmp, pk, u64 } = require('../lib/rpc')
const { prices, decimals, symbols } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAMS = [['4ckmDgGdxQoPDLUkDT3vHgSAkzA3QRdNq5ywwY4sUSJn', 'Serum v1'], ['BJ3jrUzddfuSrZHXSCxMUUQsjKEyLmuuyZebkcaFp2fg', 'Serum v1'], ['EUqojwWA2rd19FZrzeBncJsm38Jm1hEhE3zsmX3bRc2o', 'Serum v2']]
// Account flags Initialized | OpenOrders.
const OPEN_ORDERS = [5, 0, 0, 0, 0, 0, 0, 0]

const scan = async (log) => {
  const held = []
  // Everything the market owes on each side, free or in orders, to check its vaults cover it.
  const owed = new Map()
  for (const [program, name] of PROGRAMS) {
    // Slice from the market on: market 0..32, owner 32..64, base free 64, base total 72, quote free 80, quote total 88.
    const all = await scanProgram(program, [memcmp(5, OPEN_ORDERS)], { offset: 13, length: 96 })
    for (const a of all) {
      const market = pk(a.data, 0)
      const o = owed.get(market) || { base: 0n, quote: 0n }
      o.base += u64(a.data, 72)
      o.quote += u64(a.data, 88)
      owed.set(market, o)
      const baseFree = u64(a.data, 64)
      const quoteFree = u64(a.data, 80)
      if (baseFree > 0n || quoteFree > 0n) held.push({ name, owner: pk(a.data, 32), market, baseFree, quoteFree })
    }
    log(`${ program.slice(0, 4) }: ${ all.length.toLocaleString() } trading accounts`)
  }
  log(`${ held.length.toLocaleString() } with unsettled tokens`)

  // Market: base mint 53, quote mint 85, base vault 117, quote vault 165.
  const markets = [...new Set(held.map((h) => h.market))]
  const got = await accounts(markets)
  const info = new Map(markets.map((m, i) => [m, got[i] ? { base: pk(got[i].data, 53), quote: pk(got[i].data, 85), baseVault: pk(got[i].data, 117), quoteVault: pk(got[i].data, 165) } : null]))
  const vaultKeys = [...info.values()].filter(Boolean).flatMap((m) => [m.baseVault, m.quoteVault])
  const vaults = await accounts(vaultKeys)
  const vaultAmount = new Map(vaultKeys.map((k, i) => [k, vaults[i] ? u64(vaults[i].data, 64) : 0n]))
  const cover = (have, need) => (need > 0n && have < need ? Number(have) / Number(need) : 1)
  for (const [m, i] of info) {
    if (!i) continue
    i.baseShare = cover(vaultAmount.get(i.baseVault), owed.get(m).base)
    i.quoteShare = cover(vaultAmount.get(i.quoteVault), owed.get(m).quote)
  }

  const mints = [...new Set([...info.values()].filter(Boolean).flatMap((m) => [m.base, m.quote]))]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  const rows = []
  for (const h of held) {
    const m = info.get(h.market)
    if (!m || !isWallet(h.owner)) continue
    for (const [mint, raw, share] of [[m.base, h.baseFree, m.baseShare], [m.quote, h.quoteFree, m.quoteShare]]) {
      if (raw === 0n || dec[mint] == null) continue
      const amount = Number(raw) / 10 ** dec[mint]
      const value = amount * (price[mint] || 0)
      rows.push(row(h.owner, 'serum-old', `Unsettled on ${ h.name } market ${ sym[m.base] }/${ sym[m.quote] }`, sym[mint], amount, value, '', value * share, mint))
    }
  }
  return rows
}

module.exports = { key: 'serum-old', scan }
