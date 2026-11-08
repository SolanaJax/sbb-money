// Trading fees from Meteora's launchpad curve (Dynamic Bonding Curve) nobody claimed. Launchpads built on it (Believe,
// Bags, Jupiter Studio and many more) set a fee on every trade of a coin's curve, split between the launchpad ("partner",
// the config's fee claimer) and, if the launchpad allows it, the coin's creator. Each share is kept in the curve's vaults
// until claimed ("claim_trading_fee" for the partner, "claim_creator_trading_fee" for the creator, each signed by
// them). Counted: fees in the quote token (SOL, USDC and so on) of curves with no transaction for a year (no trade and
// no claim), where the one owed is a wallet. Fees kept in the coin itself are left out: hundreds of thousands of coins,
// nearly all with no price.
const { scanProgram, accountsMany, rpc, pool, memcmp, pk, u64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols, SOL } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = 'dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN'
const IDLE_DAYS = 365

const scan = async (log) => {
  // VirtualPool from 72: config 72..104, creator 104..136, partner fees in the quote token 272..280, creator fees in it
  // 360..368.
  const curves = []
  let seen = 0
  await scanProgram(PROGRAM, [memcmp(0, discriminator('VirtualPool'))], { offset: 72, length: 296 }, (page) => {
    seen += page.length
    for (const a of page) {
      const d = a.data
      const partner = u64(d, 200)
      const creator = u64(d, 288)
      if (partner || creator) curves.push({ id: a.pubkey, config: pk(d, 0), creator: pk(d, 32), partner, creatorFees: creator })
    }
  })
  log(`${ seen.toLocaleString() } curves, ${ curves.length.toLocaleString() } holding fees in their quote token`)
  // PoolConfig: quote mint 8..40, fee claimer 40..72.
  const configIds = [...new Set(curves.map((c) => c.config))]
  const configAccounts = await accountsMany(configIds, 4)
  const configs = new Map(configIds.map((c, i) => [c, configAccounts[i] && configAccounts[i].data.length >= 72 ? { quote: pk(configAccounts[i].data, 8), claimer: pk(configAccounts[i].data, 40) } : null]))
  // What each wallet is owed per curve: [wallet, curve, mint, raw].
  const owed = []
  for (const c of curves) {
    const cfg = configs.get(c.config)
    if (!cfg) continue
    const add = (wallet, raw, role) => {
      if (raw && isWallet(wallet)) owed.push({ wallet, curve: c.id, mint: cfg.quote, raw, role })
    }
    add(cfg.claimer, c.partner, 'launchpad')
    add(c.creator, c.creatorFees, 'creator')
  }
  const mints = [...new Set(owed.map((o) => o.mint))]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  const worth = (o) => (price[o.mint] && dec[o.mint] != null ? Number(o.raw) / 10 ** dec[o.mint] * price[o.mint] : 0)
  const byCurve = new Map()
  for (const o of owed) byCurve.set(o.curve, (byCurve.get(o.curve) || 0) + worth(o))
  const worthy = [...byCurve.keys()].filter((c) => byCurve.get(c) >= 0.05)
  const last = await pool(worthy, 8, (c) => rpc('getSignaturesForAddress', [c, { limit: 1 }]).then((s) => (s[0] ? s[0].blockTime || 0 : 0), () => null))
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  const idle = new Set(worthy.filter((c, i) => last[i] !== null && last[i] < cutoff))
  log(`${ worthy.length.toLocaleString() } with 5 cents or more owed to wallets, ${ idle.size.toLocaleString() } of those untouched for a year`)
  // One row per wallet, token and role: Jupiter's portfolio shows creator fees, not the launchpad's (2026-11-06).
  const rows = new Map()
  for (const o of owed.filter((x) => idle.has(x.curve) && worth(x) > 0)) {
    const k = `${ o.wallet } ${ o.mint } ${ o.role }`
    const e = rows.get(k) || { owner: o.wallet, mint: o.mint, role: o.role, amount: 0 }
    e.amount += Number(o.raw) / 10 ** dec[o.mint]
    rows.set(k, e)
  }
  return [...rows.values()].map((e) => {
    const token = e.mint === SOL ? 'SOL' : sym[e.mint]
    return row(e.owner, 'meteora-dbc-fees', `Meteora launch curve ${ e.role } fees in ${ token }`, token, e.amount, e.amount * price[e.mint],
      'Trading fees owed to this wallet from coins launched on Meteora\'s bonding curve, as the coin\'s creator or the launchpad. Claiming pays them out.',
      e.amount * price[e.mint], e.mint === SOL ? null : e.mint)
  })
}

module.exports = { key: 'meteora-dbc-fees', scan }
