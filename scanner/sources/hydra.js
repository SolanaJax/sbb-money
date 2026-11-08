// SOL waiting in Hydra split wallets (Metaplex's "fanout" program, used by many NFT projects to split royalties and
// mint takings). Money sent to a fanout sits in it until someone runs "distribute" for a member, which pays that
// member their share of everything that came in since their last payout. Anyone can run it, for any member. Counted
// per member: what distribute would pay now, after the 0.5% Hydra keeps as Metaplex's fee on new inflow. Wallet
// fanouts pay the member wallet; NFT fanouts pay whoever holds the member NFT, in a token account with no delegate.
// Hydra is still in use, so only fanouts with no transaction for a year count. Checked by simulation for real
// members (November 2026): each was paid exactly the counted amount.
const { scanProgram, accountsMany, lastActivity, memcmp, pk, u64, rpc, pool } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { solPrice } = require('../lib/prices')
const { isWallet, row, plural } = require('../lib/rows')

const PROGRAM = 'hyDQ4Nz1eYyegS6JfenyKwKzYxRsCWCriYSAjtzP4Vg'
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const NONE = '11111111111111111111111111111111'
const WALLET = 0
const NFT = 2
const FEE_BPS = 50n
const YEAR = 365 * 86400
// Too little to pay any member a dollar; leaving these out saves an activity lookup each.
const MIN_SPARE = 1000000n

// Fanout (Anchor): authority 8, name (u32 length + bytes) from 40, then holding account, total shares, total members,
// total inflow, last snapshot, bump, holding bump, unassigned shares, membership model.
const decodeFanout = (a) => {
  const d = a.data
  const o = 44 + d.readUInt32LE(40)
  return { fanout: a.pubkey, lamports: a.lamports, holding: pk(d, o), totalShares: u64(d, o + 32), totalInflow: u64(d, o + 48), lastSnapshot: u64(d, o + 56), unassigned: u64(d, o + 66), model: d[o + 74] }
}

// FanoutMembershipVoucher: fanout 8, last inflow 48, member (wallet or NFT mint) 57, shares 89.
const decodeVoucher = (a) => ({ fanout: pk(a.data, 8), lastInflow: u64(a.data, 48), key: pk(a.data, 57), shares: u64(a.data, 89) })

// Distribute first moves any SOL sent to the fanout account itself (above its rent) into the holding account, then
// adds the new money, less the fee, to the total inflow.
const owed = (f, v) => {
  const fresh = f.spare - f.lastSnapshot
  const total = f.totalInflow + fresh - (fresh * FEE_BPS) / 10000n
  return (v.shares * (total - v.lastInflow)) / f.totalShares
}

// Token account: owner 32, amount 64, delegate (COption) 72, close authority (COption) 129.
const holderOf = (t) => (t && t.owner === TOKEN && t.data.length === 165 && u64(t.data, 64) > 0n && t.data.readUInt32LE(72) === 0 && t.data.readUInt32LE(129) === 0 ? pk(t.data, 32) : null)

const scan = async (log) => {
  const [rentHolding, rentFanout] = await Promise.all([rpc('getMinimumBalanceForRentExemption', [1]), rpc('getMinimumBalanceForRentExemption', [300])])
  const all = (await scanProgram(PROGRAM, [memcmp(0, discriminator('Fanout'))], { offset: 0, length: 300 })).map(decodeFanout)
  // A fanout with unassigned shares, one short of rent, or holding less than its last snapshot cannot distribute.
  const usable = all.filter((f) => (f.model === WALLET || f.model === NFT) && f.unassigned === 0n && f.totalShares > 0n && f.lamports >= rentFanout)
  const holdings = await accountsMany(usable.map((f) => f.holding), 2)
  usable.forEach((f, i) => {
    const h = holdings[i] ? holdings[i].lamports : 0
    f.spare = h >= rentHolding ? BigInt(h - rentHolding + f.lamports - rentFanout) : 0n
  })
  const funded = usable.filter((f) => f.spare >= MIN_SPARE && f.spare >= f.lastSnapshot)
  const last = await lastActivity(funded.flatMap((f) => [f.fanout, f.holding]))
  const cutoff = Date.now() / 1000 - YEAR
  const idle = new Map(funded.filter((f) => Math.max(last.get(f.fanout), last.get(f.holding)) < cutoff).map((f) => [f.fanout, f]))
  log(`${ all.length.toLocaleString() } fanouts, ${ funded.length.toLocaleString() } holding SOL, ${ idle.size.toLocaleString() } of them idle for a year`)

  const vouchers = (await scanProgram(PROGRAM, [memcmp(0, discriminator('FanoutMembershipVoucher'))], { offset: 0, length: 97 })).map(decodeVoucher)
  const due = vouchers.filter((v) => idle.has(v.fanout) && v.shares > 0n).map((v) => ({ ...v, f: idle.get(v.fanout), raw: owed(idle.get(v.fanout), v) })).filter((v) => v.raw > 0n)

  // An NFT member is paid to the NFT's holder; its largest token account must hold it with no delegate set.
  const nfts = due.filter((v) => v.f.model === NFT)
  const largest = await pool(nfts, 4, (v) => rpc('getTokenLargestAccounts', [v.key]).then((r) => (r.value.find((x) => x.amount === '1') || {}).address, () => undefined))
  const tokenAccounts = await accountsMany(largest.filter(Boolean), 2)
  const holder = new Map(largest.filter(Boolean).map((a, i) => [a, holderOf(tokenAccounts[i])]))
  nfts.forEach((v, i) => { v.wallet = largest[i] ? holder.get(largest[i]) : null })
  due.filter((v) => v.f.model === WALLET).forEach((v) => { v.wallet = v.key })

  const byWallet = new Map()
  for (const v of due) {
    if (!v.wallet || v.wallet === NONE || !isWallet(v.wallet)) continue
    const e = byWallet.get(v.wallet) || { raw: 0n, fanouts: new Set() }
    e.raw += v.raw
    e.fanouts.add(v.fanout)
    byWallet.set(v.wallet, e)
  }
  log(`${ due.length.toLocaleString() } members owed SOL (${ nfts.length.toLocaleString() } through NFTs), ${ byWallet.size.toLocaleString() } wallets`)
  const sol = await solPrice()
  return [...byWallet.entries()].map(([wallet, e]) => {
    const amount = Number(e.raw) / 1e9
    return row(wallet, 'hydra', `Unpaid share of ${ plural(e.fanouts.size, 'Hydra split wallet', 'Hydra split wallets') }`, 'SOL', amount, amount * sol,
      'Your share of SOL sent to a Hydra (Metaplex fanout) split wallet, not paid out yet.')
  })
}

module.exports = { key: 'hydra', scan }
