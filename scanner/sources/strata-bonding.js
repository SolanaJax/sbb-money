// SOL in Strata Protocol's token bonding curves. Strata (2021-23, its team and sites are gone; the program can no longer
// be changed) let anyone launch a token on a curve: buyers paid SOL into the curve's reserve, and anyone holding the
// token can sell it back to the curve for SOL ("sell native"). Wum.bo's social tokens sat on curves priced in OPEN,
// which itself sits on a SOL curve, so they sell to OPEN and then to SOL. A curve its creator closed to selling (a
// Strata token sale) pays out only to its reserve authority ("transfer reserves native"). Curves still trade, so only
// token accounts (or, for creators, curves) with no transaction for a year count. Holders are counted at their share
// of the curve's SOL after sell fees: if everyone sold, that is what each gets; one seller alone gets that or more.
// Simulated sells and reserve transfers paid the row's SOL or more (November 2026).
const { scanProgram, programAccounts, accountsMany, lastActivity, pool, memcmp, pk, u64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { solPrice } = require('../lib/prices')
const { isWallet, row, plural } = require('../lib/rows')

const PROGRAM = 'TBondmkCYxaPCKG4CHYfVTcwQ8on31xnJrPzk8F8WsS'
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
// Strata's own wrapped SOL: its curves hold this, and the program swaps it 1:1 for real SOL on the way out.
const STRATA_SOL = 'wSo1i13zTR3wrdwvf5AMkQ8Xwa5X2X3XyUzqs5bvkBy'
const NONE = '11111111111111111111111111111111'
const IDLE_DAYS = 365
// Royalty percentages are u32 fractions of 2^32.
const PCT = 2 ** 32
// Curves and holder accounts worth less than this (in SOL) are left out before the costly lookups.
const MIN_CURVE_SOL = 0.01
const MIN_HOLDING_SOL = 0.001

// TokenBondingV0 has optional fields, so it is read field by field.
const parse = (d) => {
  let o = 8
  const key = () => { o += 32; return pk(d, o - 32) }
  const opt = (f) => (d[o++] ? f() : null)
  const u32 = () => { o += 4; return d.readUInt32LE(o - 4) }
  const n64 = () => { o += 8; return Number(u64(d, o - 8)) }
  const b = { baseMint: key(), targetMint: key(), generalAuthority: opt(key), reserveAuthority: opt(key), curveAuthority: opt(key), baseStorage: key() }
  b.royalties = [key(), key(), key(), key()]
  b.pcts = [u32(), u32(), u32(), u32()]
  b.curve = key()
  opt(n64)
  opt(n64)
  o += 8
  opt(n64)
  o += 8
  b.sellFrozen = d[o + 1] === 1
  o += 7
  opt(() => d[o++])
  b.reserveFromBonding = n64()
  b.supplyFromBonding = n64()
  b.ignoreReserve = d[o] === 1
  b.ignoreSupply = d[o + 1] === 1
  return b
}

const scan = async (log) => {
  const bondings = (await scanProgram(PROGRAM, [memcmp(0, discriminator('TokenBondingV0'))], { offset: 0, length: 520 })).map((a) => ({ pubkey: a.pubkey, ...parse(a.data) }))
  const storage = await accountsMany(bondings.map((b) => b.baseStorage), 4)
  bondings.forEach((b, i) => { b.raw = storage[i] && storage[i].data.length >= 72 ? Number(u64(storage[i].data, 64)) : 0 })
  const targets = [...new Set(bondings.map((b) => b.targetMint))]
  const mints = await accountsMany(targets, 4)
  const supply = new Map(targets.map((m, i) => [m, mints[i] ? Number(u64(mints[i].data, 36)) : 0]))

  // SOL (lamports) one raw unit of a curve's reserve sells for: 1 for Strata SOL, and for a token that itself sits on
  // a sellable SOL curve (OPEN), its share of that curve.
  const sellShare = (b) => {
    const supplyOf = b.ignoreSupply ? b.supplyFromBonding : supply.get(b.targetMint)
    const reserve = b.ignoreReserve ? Math.min(b.raw, b.reserveFromBonding) : b.raw
    return supplyOf ? (reserve / supplyOf) * (1 - b.pcts[2] / PCT) * (1 - b.pcts[3] / PCT) : 0
  }
  const solCurves = new Map(bondings.filter((b) => b.baseMint === STRATA_SOL && !b.sellFrozen).map((b) => [b.targetMint, sellShare(b)]))
  const lamportsPer = (mint) => (mint === STRATA_SOL ? 1 : solCurves.get(mint) || 0)
  const curves = bondings.filter((b) => b.raw * lamportsPer(b.baseMint) >= MIN_CURVE_SOL * 1e9)

  // Holders of each sellable curve's token, valued at their share of its reserve in lamports.
  const holdings = []
  await pool(curves.filter((b) => !b.sellFrozen), 4, async (b) => {
    const perUnit = sellShare(b) * lamportsPer(b.baseMint)
    // Token account: owner at 32, amount at 64.
    for (const a of await programAccounts(TOKEN, [{ dataSize: 165 }, memcmp(0, b.targetMint)], { offset: 32, length: 40 })) {
      const owner = pk(a.data, 0)
      const lamports = Number(u64(a.data, 32)) * perUnit
      if (isWallet(owner) && owner !== NONE && lamports >= MIN_HOLDING_SOL * 1e9) holdings.push({ account: a.pubkey, owner, lamports, kind: 'holder' })
    }
  })
  // Curves closed to selling: their reserve authority can take it all.
  for (const b of curves.filter((c) => c.sellFrozen && c.reserveAuthority && isWallet(c.reserveAuthority))) {
    holdings.push({ account: b.pubkey, owner: b.reserveAuthority, lamports: b.raw * lamportsPer(b.baseMint), kind: 'creator' })
  }

  const last = await lastActivity(holdings.map((h) => h.account))
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  const byOwner = new Map()
  for (const h of holdings) {
    if (last.get(h.account) >= cutoff) continue
    const e = byOwner.get(h.owner) || { lamports: 0, holder: 0, creator: 0 }
    e.lamports += h.lamports
    e[h.kind]++
    byOwner.set(h.owner, e)
  }
  log(`${ bondings.length.toLocaleString() } curves, ${ curves.length.toLocaleString() } holding ${ MIN_CURVE_SOL } SOL or more, ${ holdings.length.toLocaleString() } positions, ${ byOwner.size.toLocaleString() } wallets idle for a year`)
  const sol = await solPrice()
  return [...byOwner.entries()].map(([owner, { lamports, holder, creator }]) => {
    const parts = [holder && `tokens you can sell back to ${ plural(holder, 'Strata bonding curve', 'Strata bonding curves') }`, creator && `SOL raised by ${ plural(creator, 'Strata token sale', 'Strata token sales') } you launched`].filter(Boolean)
    const position = parts.join(' and ')
    return row(owner, 'strata-bonding', position[0].toUpperCase() + position.slice(1), 'SOL', lamports / 1e9, (lamports / 1e9) * sol,
      creator && !holder ? 'The curve is closed to selling, so only you, as its reserve authority, can take the SOL out.' : 'Counted at your share of the curve\'s SOL. Selling alone can pay more.')
  })
}

module.exports = { key: 'strata-bonding', scan }
