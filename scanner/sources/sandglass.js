// Tokens left in Sandglass, the yield-trading protocol (by the Lifinity team) whose app shut down: each market splits a
// yield-bearing token (SY, an LST or stablecoin) into principal (PT) and yield (YT) tokens, with an LP token on top.
// After a market matures, holders redeem their PT, YT and LP back into SY from the market's SY vault. We count the PT,
// YT and LP a wallet still has staked in its Sandglass account (owner at offset 41). Each unit redeems to a fixed
// amount of SY, measured once per market by simulating the real unstake + redeem for a live holder (November 2026):
// PT redeems near the LST's maturity exchange rate, YT to the small leftover yield, LP to its share of the pool's PT
// and YT. Those rates are frozen once a market has matured. SY is valued by Jupiter and capped per wallet at the SY
// vault's live balance, the real money behind the claims. Only matured markets whose redeem simulated clean are here;
// Token-2022 SY markets and ones whose SY needs a Kamino reserve refresh to redeem are left out (see NOTE below).
const { scanProgram, accountsMany, memcmp, pk, u64 } = require('../lib/rpc')
const { prices, decimals, symbols } = require('../lib/prices')
const { isWallet, row, plural } = require('../lib/rows')

const PROGRAM = 'SANDsy8SBzwUE8Zio2mrYZYqL52Phr2WQb9DDKuXMVK'
const MARKET = Buffer.from('dbbed53700e3c69a', 'hex')
const USER = Buffer.from('143c2779c5b39ddc', 'hex')

// SY the staked positions of one matured market redeem to, in SY raw units per raw PT / YT / LP unit (PT/YT/LP share
// the SY token's decimals). Measured by simulating unstake + redeem for a real holder; 0 where that leg pays nothing.
// NOTE: markets left out because their redeem could not be simulated clean: CZnZHPw7 and 9KTy4xyU (SY is a Kamino
// cToken, redeem needs a reserve refresh CPI), hzmYvfvU and GrzLxEjH (Token-2022 SY). Their SY vaults hold about
// $2,500 together.
const RATES = {
  '6SbYW288Kje2WD6TRRcAmikhA76cijBi36y1wYt4RsdN': { pt: 0.7171705399, yt: 0.1876303725, lp: 0.894966694 },
  Amu99crLdqbfpzrBbfrXHu1myWoCNXrSu7RRkHZJ1Ymv: { pt: 0.8347543708, yt: 0.0723085437, lp: 0.9018278312 },
  GLbDcuvEB2TLPQrAH6aG9tfRTkUeTHW9Nher2bsLVDu4: { pt: 1, yt: 0, lp: 1.0228882621 },
  '5ofpU1rU4ajg3LuHKSMBBWHDubTW1XF7x6tCAXsk5Gju': { pt: 0.845871825, yt: 0.0706681914, lp: 0.916558098 },
  '7Rywj5jGRqHr4YHPPoMUUZ1MSZPQzUVrVvZVUiKxaWnj': { pt: 1, yt: 0, lp: 1.0244193852 },
  '4K9VeqpZNCVHtZN9mKJpTihp4N8a9LeS35qBnqqM83Et': { pt: 0.8520274738, yt: 0.0659310529, lp: 0 },
  FaZ6MkHZxU9D8nbbT6FjzzeYC4bevQq3ZNnzmLQEZY8G: { pt: 1, yt: 0, lp: 0.9784892235 },
  GpkBYWjccrT1e1T5TJKA15CmSeMNkbANvEfQUCnWGSn9: { pt: 1, yt: 0, lp: 0.9833032889 },
  EZcRjKu1TpXA1kozWxwAgJ9YpWdW74irMpWyN6cuVNmH: { pt: 1, yt: 0, lp: 0.99975 },
  '8BTZiJ5G8SkB69bPtGfA2eiyYhkqbDhf8ryxovJFVnuJ': { pt: 1, yt: 0, lp: 0 }
}

// Market: SY mint at 527, SY vault (a token account the program owns) at 719.
const SY_MINT = 527
const SY_VAULT = 719
// Sandglass account: owner at 41, staked PT at 121, staked YT at 153, staked LP at 185.
const OWNER = 41
const STAKED = { pt: 121, yt: 153, lp: 185 }

const scan = async (log) => {
  const keys = Object.keys(RATES)
  const markets = await accountsMany(keys, 4)
  const live = keys.map((key, i) => markets[i] && ({ key, syMint: pk(markets[i].data, SY_MINT), vault: pk(markets[i].data, SY_VAULT) })).filter(Boolean)
  const vaultAccounts = await accountsMany(live.map((m) => m.vault), 4)
  live.forEach((m, i) => { m.vaultRaw = vaultAccounts[i] && vaultAccounts[i].data.length >= 72 ? u64(vaultAccounts[i].data, 64) : 0n })
  const byKey = new Map(live.map((m) => [m.key, m]))

  // Each wallet's SY claim per market, from its staked PT / YT / LP times that market's redeem rates.
  const claims = new Map()
  const perMarket = new Map()
  await scanProgram(PROGRAM, [memcmp(0, USER)], { offset: 0, length: 200 }, (page) => {
    for (const u of page) {
      const market = byKey.get(pk(u.data, 9))
      const owner = pk(u.data, OWNER)
      if (!market || !isWallet(owner) || owner === '11111111111111111111111111111111') continue
      const rate = RATES[market.key]
      const raw = Number(u64(u.data, STAKED.pt)) * rate.pt + Number(u64(u.data, STAKED.yt)) * rate.yt + Number(u64(u.data, STAKED.lp)) * rate.lp
      if (raw < 1) continue
      const k = `${ market.key } ${ owner }`
      claims.set(k, (claims.get(k) || 0) + raw)
      perMarket.set(market.key, (perMarket.get(market.key) || 0) + raw)
    }
  })

  // A market pays out only as far as its SY vault still holds SY, so scale a market's claims down if they exceed it.
  const scaleOf = (key) => {
    const vault = Number(byKey.get(key).vaultRaw)
    const want = perMarket.get(key) || 0
    return want > vault ? vault / want : 1
  }

  // One row per wallet and SY token, since markets can share an SY token.
  const syMints = [...new Set(live.map((m) => m.syMint))]
  const [price, dec, sym] = await Promise.all([prices(syMints), decimals(syMints), symbols(syMints)])
  const byOwnerMint = new Map()
  for (const [k, raw] of claims) {
    const [key, owner] = k.split(' ')
    const mint = byKey.get(key).syMint
    const amount = (raw * scaleOf(key)) / 10 ** (dec[mint] ?? 0)
    const e = byOwnerMint.get(`${ owner } ${ mint }`) || { owner, mint, amount: 0, markets: 0 }
    e.amount += amount
    e.markets++
    byOwnerMint.set(`${ owner } ${ mint }`, e)
  }
  log(`${ live.length } matured markets, ${ byOwnerMint.size.toLocaleString() } wallet positions`)

  return [...byOwnerMint.values()].filter((e) => dec[e.mint] != null && price[e.mint]).map((e) => {
    const value = e.amount * price[e.mint]
    return row(e.owner, 'sandglass', `Staked tokens in ${ plural(e.markets, 'Sandglass market', 'Sandglass markets') }`, sym[e.mint], e.amount, value,
      'PT, YT and LP you still have staked in Sandglass, redeemable for the market\'s underlying token now that it has matured.', value, e.mint)
  })
}

module.exports = { key: 'sandglass', scan }
