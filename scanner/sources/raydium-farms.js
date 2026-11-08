// Raydium's old farms (farm programs v3, v4 and v5, 2021-22, all ended): LP tokens still staked in them and rewards
// earned but never claimed. Withdrawing pays both out; on v3 and v5 it also closes the stake's record (its "ledger"),
// which pays back that account's deposit, even for a ledger with nothing left in it. The LP is Raydium AMM v4 LP,
// counted at what the pool pays out for it. RAY staking, the one live pool on v3, is in raydium-staking.
const { scanProgram, programAccounts, accountsMany, rpc, memcmp, pk, u64, pool } = require('../lib/rpc')
const { prices, decimals, symbols, solPrice } = require('../lib/prices')
const { isWallet, row, tally, plural, shortMint } = require('../lib/rows')

const AMM = '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8'
const STAKING_POOL = '4EwbZo8BZXP5313z5A2H11MRBP15M5n6YxfmkjXESKAW'
const NONE = '11111111111111111111111111111111'
// Each program's farm size, its ledger sizes with how wide their reward debts are, what rewards are scaled by, and
// whether withdrawing closes the ledger (checked by simulating it: v4's stay open).
const PROGRAMS = [
  { id: 'EhhTKczWMGQt46ynNeRX1WfeagwwJd7ufHvCDjRxjo5Q', v: 3, size: 200, ledgers: [[88, 8], [232, 16]], scale: 10n ** 9n, closes: true },
  { id: 'CBuCnLe26faBpcBP2fktp4rp8abpcAnTWft6ZrP5Q4T', v: 4, size: 224, ledgers: [[96, 8], [248, 16]], scale: 10n ** 9n, closes: false },
  { id: '9KEPoZmtHUrBbhWN1v1KWLMkkvwY6WLtAVUCPRtRjP4z', v: 5, size: 224, ledgers: [[96, 8], [248, 16]], scale: 10n ** 15n, closes: true }
]

const u128 = (buf, o) => buf.readBigUInt64LE(o) + (buf.readBigUInt64LE(o + 8) << 64n)

// Farm state (Raydium SDK, farm/layout.ts). v3: LP vault 16, reward vault 48, per-share reward (u128) 168, last slot
// 184, per-slot reward 192. v4 and v5: LP vault 16, reward A vault 48, per-share 88, per-slot 104, reward B flag 112,
// vault 113, per-share 160, per-slot 176, last slot 184.
const readFarm = (p, key, d) => {
  const rewards = p.v === 3
    ? [{ vault: pk(d, 48), perShare: u128(d, 168), perSlot: u64(d, 192) }]
    : [{ vault: pk(d, 48), perShare: u128(d, 88), perSlot: u64(d, 104) }, ...(d[112] ? [{ vault: pk(d, 113), perShare: u128(d, 160), perSlot: u64(d, 176) }] : [])]
  return { key, p, lpVault: pk(d, 16), lastSlot: u64(d, 184), rewards: rewards.filter((r) => r.vault !== NONE) }
}

// Ledgers: state 0, farm 8, owner 40, deposited 72, reward debts from 80.
const readLedgers = async (p, farms, log) => {
  const out = []
  for (const [size, width] of p.ledgers) {
    const n = p.v === 3 ? 1 : 2
    await scanProgram(p.id, [{ dataSize: size }], { offset: 0, length: 80 + n * width }, (page) => {
      for (const a of page) {
        const farm = farms.get(pk(a.data, 8))
        if (!farm || u64(a.data, 0) !== 1n) continue
        const debts = Array.from({ length: n }, (_, i) => (width === 8 ? u64(a.data, 80 + i * 8) : u128(a.data, 80 + i * 16)))
        out.push({ farm, owner: pk(a.data, 40), deposited: u64(a.data, 72), debts, lamports: a.lamports })
      }
    })
  }
  log(`v${ p.v }: ${ out.length.toLocaleString() } ledgers`)
  return out
}

// Rows for the farms that pass `wanted`: staked LP (as the pool's two tokens) or staked token, unclaimed rewards and
// ledger deposits. `title(name)` starts each row's position.
const farmRows = async (log, wanted, protocol, title) => {
  const farms = new Map()
  for (const p of PROGRAMS) {
    for (const a of await programAccounts(p.id, [{ dataSize: p.size }], { offset: 0, length: p.size })) {
      if (wanted(a.pubkey)) farms.set(a.pubkey, readFarm(p, a.pubkey, a.data))
    }
  }
  const vaultKeys = [...farms.values()].flatMap((f) => [f.lpVault, ...f.rewards.map((r) => r.vault)])
  const got = await accountsMany(vaultKeys, 4)
  const vault = new Map(vaultKeys.map((k, i) => [k, got[i] && got[i].data.length === 165 ? { mint: pk(got[i].data, 0), amount: u64(got[i].data, 64) } : null]))
  for (const f of farms.values()) {
    f.lp = vault.get(f.lpVault)
    f.rewards = f.rewards.filter((r) => vault.get(r.vault)).map((r) => ({ ...r, ...vault.get(r.vault) }))
  }

  // A farm still paying out (only RAY staking) has its per-share reward brought up to now, as the program does first.
  const slot = BigInt(await rpc('getSlot'))
  for (const f of farms.values()) {
    if (!f.lp || f.lp.amount === 0n || slot <= f.lastSlot) continue
    for (const r of f.rewards) r.perShare += r.perSlot * (slot - f.lastSlot) * f.p.scale / f.lp.amount
  }

  let ledgers = []
  for (const p of PROGRAMS) ledgers = ledgers.concat(await readLedgers(p, farms, log))
  // What every ledger is owed, wallets or not, to check each farm's vaults cover it.
  for (const l of ledgers) {
    const f = l.farm
    l.pending = f.rewards.map((r, i) => {
      const owed = l.deposited * r.perShare / f.p.scale - (l.debts[i] || 0n)
      return owed > 0n ? owed : 0n
    })
    f.lpOwed = (f.lpOwed || 0n) + l.deposited
    f.rewards.forEach((r, i) => { r.owed = (r.owed || 0n) + l.pending[i] })
  }
  const cover = (have, need) => (need > 0n && have < need ? Number(have) / Number(need) : 1)

  // Each LP mint's AMM v4 pool: base vault 336, quote vault 368, base mint 400, quote mint 432, LP mint 464, open
  // orders 496, base and quote still to take as fees 192 and 200, LP in circulation 720. What one LP pays out is the
  // pool's tokens (vaults, plus any left in its open orders, less the fees) over LP in circulation.
  const lpMints = [...new Set([...farms.values()].filter((f) => f.lp && f.lpOwed).map((f) => f.lp.mint))]
  const pools = new Map()
  await pool(lpMints, 3, async (m) => {
    const [a] = await programAccounts(AMM, [{ dataSize: 752 }, memcmp(464, m)], { offset: 0, length: 752 })
    if (a) pools.set(m, { baseVault: pk(a.data, 336), quoteVault: pk(a.data, 368), base: pk(a.data, 400), quote: pk(a.data, 432), openOrders: pk(a.data, 496), baseFees: u64(a.data, 192), quoteFees: u64(a.data, 200), supply: u64(a.data, 720), status: u64(a.data, 0) })
  })
  const poolKeys = [...pools.values()].flatMap((x) => [x.baseVault, x.quoteVault, x.openOrders])
  const poolAccs = await accountsMany(poolKeys, 4)
  const acc = new Map(poolKeys.map((k, i) => [k, poolAccs[i]]))
  const amountOf = (k) => (acc.get(k) && acc.get(k).data.length === 165 ? u64(acc.get(k).data, 64) : 0n)
  for (const x of pools.values()) {
    const oo = acc.get(x.openOrders)
    const inOrders = oo && oo.data.length === 3228 ? [u64(oo.data, 85), u64(oo.data, 101)] : [0n, 0n]
    x.baseTotal = amountOf(x.baseVault) + inOrders[0] - x.baseFees
    x.quoteTotal = amountOf(x.quoteVault) + inOrders[1] - x.quoteFees
  }
  // Withdrawing from the pool was simulated on its current status, 6 (swap only); others are left out.
  const usable = (x) => x && x.status === 6n && x.supply > 0n
  log(`${ farms.size } farms, ${ lpMints.length } LP tokens staked, ${ [...pools.values()].filter(usable).length } in pools that pay out`)

  // A staked token with no AMM v4 pool (RAY in RAY staking) is counted as itself; LP of Raydium's closed v2 and v3
  // AMMs has no price, so it drops out.
  const mints = [...new Set([...pools.values()].flatMap((x) => [x.base, x.quote]).concat([...farms.values()].flatMap((f) => f.rewards.map((r) => r.mint)), lpMints.filter((m) => !pools.has(m))))]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  const sol = await solPrice()

  // One wallet's stake in one farm can sit in several ledgers: add them up first.
  const stakes = new Map()
  const rent = tally()
  for (const l of ledgers) {
    if (!isWallet(l.owner)) continue
    if (l.farm.p.closes) rent.add(l.owner, l.lamports)
    const k = `${ l.owner } ${ l.farm.key }`
    const s = stakes.get(k) || { owner: l.owner, farm: l.farm, deposited: 0n, pending: l.farm.rewards.map(() => 0n) }
    s.deposited += l.deposited
    l.pending.forEach((p, i) => { s.pending[i] += p })
    stakes.set(k, s)
  }

  const rows = []
  const tokenRow = (owner, position, mint, raw, share) => {
    if (raw <= 0n || dec[mint] == null) return
    const amount = Number(raw) / 10 ** dec[mint]
    const value = amount * (price[mint] || 0)
    rows.push(row(owner, protocol, position, sym[mint], amount, value, '', value * share, mint))
  }
  for (const s of stakes.values()) {
    const f = s.farm
    const x = f.lp && pools.get(f.lp.mint)
    const name = x ? `${ sym[x.base] }/${ sym[x.quote] }` : f.lp ? sym[f.lp.mint] || shortMint(f.lp.mint) : '?'
    const share = f.lp ? cover(f.lp.amount, f.lpOwed) : 0
    if (s.deposited > 0n && usable(x)) {
      tokenRow(s.owner, `${ title(name) } LP: ${ sym[x.base] }`, x.base, s.deposited * x.baseTotal / x.supply, share)
      tokenRow(s.owner, `${ title(name) } LP: ${ sym[x.quote] }`, x.quote, s.deposited * x.quoteTotal / x.supply, share)
    } else if (s.deposited > 0n && !x) tokenRow(s.owner, `${ title(name) }: staked ${ name }`, f.lp.mint, s.deposited, share)
    f.rewards.forEach((r, i) => tokenRow(s.owner, `${ title(name) }: unclaimed ${ sym[r.mint] }`, r.mint, s.pending[i], cover(r.amount, r.owed)))
  }
  for (const [owner, { n, lamports }] of rent.entries()) {
    rows.push(row(owner, protocol, plural(n, 'Raydium farm ledger', 'Raydium farm ledgers'), 'SOL', lamports / 1e9, (lamports / 1e9) * sol, 'Deposits held by farm records this wallet opened. Withdrawing closes them and pays them back.'))
  }
  return rows
}

const scan = (log) => farmRows(log, (key) => key !== STAKING_POOL, 'raydium-farms', (name) => `Raydium farm ${ name }`)

module.exports = { key: 'raydium-farms', scan, farmRows, STAKING_POOL }
