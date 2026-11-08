// Creator fees in Raydium standard (CPMM) pools nobody collected. Pools made with the creator fee on (most coins that
// moved from Raydium LaunchLab and bonk.fun, and pools made that way by hand) keep a cut of every trade for the wallet
// that made the pool, counted in the pool until it collects ("collect_creator_fee", signed by the pool's creator; the
// Raydium site has a button for it). Raydium keeps a share when it is collected (5% now), which is left out. Counted:
// pools made by a wallet with no transaction for a year, so it collected nothing for a year (a collect is signed by it).
const { scanProgram, accountsMany, rpc, pool, memcmp, pk, u64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols, SOL } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C'
const IDLE_DAYS = 365

const scan = async (log) => {
  // PoolState from 8: config 8..40, creator 40..72, mints 168..232, creator fee on 390, creator fees owed in each
  // token 397..413. Filtered to pools with the creator fee on.
  const owed = []
  await scanProgram(PROGRAM, [memcmp(0, discriminator('PoolState')), memcmp(390, [1])], { offset: 8, length: 405 }, (page) => {
    for (const a of page) {
      const creator = pk(a.data, 32)
      const amounts = [u64(a.data, 389), u64(a.data, 397)]
      if ((amounts[0] || amounts[1]) && isWallet(creator)) owed.push({ creator, config: pk(a.data, 0), mints: [pk(a.data, 160), pk(a.data, 192)], amounts })
    }
  })
  // AmmConfig: the share of creator fees that goes to Raydium rather than the creator, in millionths, at 116.
  const configs = [...new Set(owed.map((o) => o.config))]
  const configAccounts = await accountsMany(configs, 4)
  const keep = new Map(configs.map((c, i) => [c, configAccounts[i] && configAccounts[i].data.length >= 124 ? 1 - Number(u64(configAccounts[i].data, 116)) / 1e6 : 0]))
  const mints = [...new Set(owed.flatMap((o) => o.mints))]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  const byKey = new Map()
  for (const o of owed) {
    o.mints.forEach((m, j) => {
      if (!o.amounts[j] || !price[m] || dec[m] == null) return
      const k = `${ o.creator } ${ m }`
      const e = byKey.get(k) || { owner: o.creator, mint: m, amount: 0 }
      e.amount += Number(o.amounts[j]) / 10 ** dec[m] * keep.get(o.config)
      byKey.set(k, e)
    })
  }
  const total = new Map()
  for (const e of byKey.values()) total.set(e.owner, (total.get(e.owner) || 0) + e.amount * price[e.mint])
  const wallets = [...total.keys()].filter((w) => total.get(w) >= 1)
  const last = await pool(wallets, 8, (w) => rpc('getSignaturesForAddress', [w, { limit: 1 }]).then((s) => (s[0] ? s[0].blockTime || 0 : 0), () => null))
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  const idle = new Set(wallets.filter((w, i) => last[i] !== null && last[i] < cutoff))
  log(`${ owed.length.toLocaleString() } pools made by wallets with creator fees owed, ${ wallets.length.toLocaleString() } creators owed $1 or more, ${ idle.size.toLocaleString() } with no transaction for a year`)
  return [...byKey.values()].filter((e) => idle.has(e.owner)).map((e) => {
    const token = e.mint === SOL ? 'SOL' : sym[e.mint]
    return row(e.owner, 'raydium-creator-fees', `Raydium pool creator fees in ${ token }`, token, e.amount, e.amount * price[e.mint],
      'Trading fees owed to this wallet as the creator of Raydium pools, never collected. Collecting pays them to the wallet.',
      e.amount * price[e.mint], e.mint === SOL ? null : e.mint)
  })
}

module.exports = { key: 'raydium-creator-fees', scan }
