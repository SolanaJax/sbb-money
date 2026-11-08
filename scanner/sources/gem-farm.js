// NFTs and tokens left in Gem Bank vaults: the staking vaults of Gem Farm, the open-source NFT staking kit many 2021-22
// projects ran (its makers, Gemworks, are gone), and of DeGods' copy of it. The vault's owner takes them back with
// the bank's "withdraw gem"; a vault its farm still locks needs the farm's "unstake" first (twice, as these farms have
// no cooldown), which charges the farm's unstaking fee once. Both checked by simulation for real owners (November
// 2026). Token amounts are priced by Jupiter. An NFT counts at its collection's Magic Eden floor, and only if the
// collection traded in the last 7 days; NFTs with no such price are left out (counted in the log).
const { PublicKey } = require('@solana/web3.js')
const { scanProgram, accountsMany, memcmp, pk, u64, rpc, sleep } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols, solPrice } = require('../lib/prices')
const { isWallet, row, plural } = require('../lib/rows')

const DEPLOYMENTS = [
  { name: 'Gem Farm', bank: 'bankHHdqMuaaST4qQk6mkzxGeKPHWmqdgor6Gs8r88m', farm: 'farmL4xeBFVXJqtfxCzU9b28QACM7E2W2ctT6epAjvE' },
  { name: 'DeGods\' Gem Farm', bank: '6VJpeYFy87Wuv4KvwqD5gyFBTkohqZTqs6LgbCJ8tDBA', farm: 'FQzYycoqRjmZTgCcTTAkzceH2Ju8nzNLa5d78K3yAhVW' }
]
const ME = 'https://api-mainnet.magiceden.dev/v2'
const STAKED = 1
const FROZEN = 2

// Magic Eden's public API allows 180 calls a minute; one at a time, at least 1.1s apart, is well inside that.
let lastCall = 0
const magicEden = async (path) => {
  for (let attempt = 0; attempt < 5; attempt++) {
    await sleep(Math.max(0, lastCall + 1100 - Date.now()))
    lastCall = Date.now()
    const r = await fetch(`${ ME }${ path }`, { signal: AbortSignal.timeout(30000) }).catch(() => null)
    if (r && r.ok) return r.json().catch(() => null)
    if (r && r.status !== 429 && r.status < 500) return null
    await sleep(5000 * (attempt + 1))
  }
  return null
}

// Floor in SOL per NFT, and its collection's name, by mint: one Magic Eden lookup per verified collection.
const floors = async (mints, log) => {
  const groups = new Map()
  for (let i = 0; i < mints.length; i += 1000) {
    for (const a of (await rpc('getAssetBatch', { ids: mints.slice(i, i + 1000) })) || []) {
      const c = a && a.grouping && a.grouping.find((g) => g.group_key === 'collection')
      if (c) groups.set(c.group_value, [...(groups.get(c.group_value) || []), a.id])
    }
  }
  const out = new Map()
  for (const members of groups.values()) {
    const token = await magicEden(`/tokens/${ members[0] }`)
    const stats = token && token.collection ? await magicEden(`/collections/${ token.collection }/stats`) : null
    if (!stats || !stats.floorPrice || !stats.volume7d) continue
    for (const m of members) out.set(m, { sol: stats.floorPrice / 1e9, name: token.collectionName || token.collection })
  }
  log(`${ groups.size.toLocaleString() } collections, ${ new Set([...out.values()].map((f) => f.name)).size } with a recent Magic Eden price`)
  return out
}

// GemDepositReceipt: vault 8, gem box 40, gem mint 72, gem count 104. Vault: bank 8, owner 40, locked 169. Farm: bank
// 139, unstaking fee 187. Farmer (address from "farmer" + farm + owner): state 104.
const scanDeployment = async (d) => {
  const receipts = (await scanProgram(d.bank, [memcmp(0, discriminator('GemDepositReceipt'))], { offset: 0, length: 112 }))
    .map((a) => ({ vault: pk(a.data, 8), box: pk(a.data, 40), mint: pk(a.data, 72), count: u64(a.data, 104) })).filter((g) => g.count > 0n)
  const vaultKeys = [...new Set(receipts.map((g) => g.vault))]
  const [vaults, boxes] = await Promise.all([accountsMany(vaultKeys, 2), accountsMany(receipts.map((g) => g.box), 2)])
  const vaultOf = new Map(vaultKeys.map((v, i) => [v, vaults[i] && { bank: pk(vaults[i].data, 8), owner: pk(vaults[i].data, 40), locked: vaults[i].data[169] === 1 }]))
  const farms = new Map((await scanProgram(d.farm, [memcmp(0, discriminator('Farm'))], { offset: 0, length: 195 })).map((f) => [pk(f.data, 139), { farm: f.pubkey, fee: Number(u64(f.data, 187)) }]))
  const held = []
  receipts.forEach((g, i) => {
    const v = vaultOf.get(g.vault)
    const b = boxes[i]
    // The box must still hold the gems and not be frozen, or the withdrawal fails.
    if (!v || !b || b.data.length < 109 || b.data[108] === FROZEN || !isWallet(v.owner)) return
    if (v.locked && !farms.has(v.bank)) return
    const raw = u64(b.data, 64) < g.count ? u64(b.data, 64) : g.count
    if (raw > 0n) held.push({ ...g, raw, owner: v.owner, farm: v.locked ? farms.get(v.bank) : null })
  })
  // The unstaking fee is charged once per staked farmer.
  const staked = [...new Map(held.filter((h) => h.farm).map((h) => [`${ h.farm.farm } ${ h.owner }`, h])).values()]
  const farmers = await accountsMany(staked.map((h) => PublicKey.findProgramAddressSync([Buffer.from('farmer'), new PublicKey(h.farm.farm).toBuffer(), new PublicKey(h.owner).toBuffer()], new PublicKey(d.farm))[0].toBase58()), 2)
  const fees = new Map()
  staked.forEach((h, i) => { if (farmers[i] && farmers[i].data[104] === STAKED) fees.set(h.owner, (fees.get(h.owner) || 0) + h.farm.fee) })
  return { held, fees }
}

const scan = async (log) => {
  const sol = await solPrice()
  const rows = []
  for (const d of DEPLOYMENTS) {
    const { held, fees } = await scanDeployment(d)
    const mints = [...new Set(held.map((h) => h.mint))]
    const dec = await decimals(mints)
    const nftMints = mints.filter((m) => dec[m] === 0)
    const tokenMints = mints.filter((m) => dec[m] > 0)
    const [price, sym, floor] = await Promise.all([prices(tokenMints), symbols(tokenMints), floors(nftMints, log)])
    const byKey = new Map()
    let unpriced = 0
    for (const h of held) {
      const f = dec[h.mint] === 0 ? floor.get(h.mint) : null
      if (dec[h.mint] === 0 && !f) { unpriced += Number(h.raw); continue }
      if (dec[h.mint] > 0 && !price[h.mint]) continue
      const k = f ? `${ h.owner } ${ f.name }` : `${ h.owner } ${ h.mint }`
      const e = byKey.get(k) || { owner: h.owner, mint: f ? null : h.mint, name: f ? f.name : sym[h.mint], amount: 0, value: 0 }
      const amount = f ? Number(h.raw) : Number(h.raw) / 10 ** dec[h.mint]
      e.amount += amount
      e.value += f ? amount * f.sol * sol : amount * price[h.mint]
      byKey.set(k, e)
    }
    log(`${ d.name }: ${ held.length.toLocaleString() } deposits a wallet can take back, ${ byKey.size.toLocaleString() } priced; ${ unpriced.toLocaleString() } NFTs with no recent price left out`)
    const charged = new Set()
    for (const e of byKey.values()) {
      // The fee comes off the owner's first row only.
      const fee = !charged.has(e.owner) && fees.has(e.owner) ? (fees.get(e.owner) / 1e9) * sol : 0
      charged.add(e.owner)
      const backed = Math.max(0, e.value - fee)
      const isNft = !e.mint
      rows.push(row(e.owner, 'gem-farm', isNft ? `${ plural(e.amount, 'NFT', 'NFTs') } staked in ${ d.name }` : `Tokens left in ${ d.name }`, e.name, e.amount, e.value,
        isNft ? 'NFTs counted at their collection\'s Magic Eden floor.' : '', backed, e.mint))
    }
  }
  return rows
}

module.exports = { key: 'gem-farm', scan }
