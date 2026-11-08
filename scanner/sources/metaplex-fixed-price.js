// Sales proceeds in Metaplex's Fixed Price Sale program (NFT editions sold at a set price, 2022 to 2024). Each sale's
// takings sit in its treasury until the market ends, and then each creator of the NFT (and the market's owner, on a
// resale) withdraws their cut once ("withdraw"). Counted per wallet: its cut of each ended market it has not taken
// yet, plus open-ended markets the wallet owns itself, since it can close them ("close market") and then withdraw.
const { PublicKey } = require('@solana/web3.js')
const { scanProgram, accountsMany, memcmp, pk, u64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols, solPrice, SOL } = require('../lib/prices')
const { isWallet, row, plural } = require('../lib/rows')

const PROGRAM = new PublicKey('SaLeTjyUa5wXHnGuewUSyJ5JWZaHwz3TxqUntCE9czo')
const METADATA = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s')
const NATIVE = '11111111111111111111111111111111'
const ENDED = 4

const key = (k) => new PublicKey(k).toBuffer()
const pda = (program, ...seeds) => PublicKey.findProgramAddressSync(seeds, program)[0].toBase58()
const metadataOf = (mint) => pda(METADATA, Buffer.from('metadata'), METADATA.toBuffer(), key(mint))

// Market (Anchor): store 8, selling resource 40, treasury mint 72, treasury holder 104, treasury owner 136, owner 168,
// name and description (u32 length + bytes), mutable, price, Option<pieces per wallet>, start, Option<end>, state,
// funds collected.
const decodeMarket = (m) => {
  const d = m.data
  let o = 200
  for (let i = 0; i < 2; i++) o += 4 + d.readUInt32LE(o)
  o += 9
  o += d[o] === 1 ? 9 : 1
  const start = Number(u64(d, o))
  const end = d[o + 8] === 1 ? Number(u64(d, o + 9)) : null
  o += 8 + (end == null ? 1 : 9)
  return { market: m.pubkey, resource: pk(d, 40), mint: pk(d, 72), holder: pk(d, 104), owner: pk(d, 168), start, end, state: d[o], funds: u64(d, o + 1) }
}

// Metadata: name, symbol and uri (u32 length + bytes) from 65, royalty (u16), Option<Vec<{ address, verified, share }>>,
// primary sale happened.
const decodeMetadata = (d) => {
  let o = 65
  for (let i = 0; i < 3; i++) o += 4 + d.readUInt32LE(o)
  const fee = BigInt(d.readUInt16LE(o))
  const creators = []
  if (d[o + 2] === 1) {
    const n = d.readUInt32LE(o + 3)
    for (let i = 0; i < n; i++) creators.push({ address: pk(d, o + 7 + 34 * i), share: BigInt(d[o + 7 + 34 * i + 33]) })
    o += 7 + 34 * n
  } else o += 3
  return { fee, creators, primarySale: d[o] === 1 }
}

// PrimaryMetadataCreators (Anchor): Vec<{ address, verified, share }> from 8.
const decodePrimaryCreators = (d) => Array.from({ length: d.readUInt32LE(8) }, (_, i) => ({ address: pk(d, 12 + 34 * i), share: BigInt(d[12 + 34 * i + 33]) }))

// The withdraw instruction's split: on a first sale the creators (as saved for the sale) share all of it; on a resale
// they share the royalty and the market's owner gets the rest.
const cuts = (mk, md, primaryCreators) => {
  const out = new Map()
  const add = (wallet, raw) => out.set(wallet, (out.get(wallet) || 0n) + raw)
  if (!md.primarySale) {
    for (const c of primaryCreators || []) add(c.address, (mk.funds * c.share) / 100n)
    return out
  }
  const royalty = (mk.funds * md.fee) / 10000n
  for (const c of md.creators) add(c.address, (royalty * c.share) / 100n)
  add(mk.owner, mk.funds - royalty)
  return out
}

const scan = async (log) => {
  const now = Date.now() / 1000
  const markets = (await scanProgram(PROGRAM.toBase58(), [memcmp(0, discriminator('Market'))], { offset: 0, length: 400 })).map(decodeMarket).filter((m) => m.funds > 0n)
  const holders = await accountsMany(markets.map((m) => m.holder), 5)
  markets.forEach((m, i) => {
    const h = holders[i]
    m.held = !h ? 0n : m.mint === NATIVE ? BigInt(h.lamports) : h.data.length === 165 && pk(h.data, 0) === m.mint ? u64(h.data, 64) : 0n
  })
  const ended = (m) => (m.end != null ? now > m.end : m.state === ENDED)
  const live = markets.filter((m) => m.held > 0n && (ended(m) || (m.end == null && m.start <= now)))
  log(`${ markets.length.toLocaleString() } markets that sold something, ${ live.length.toLocaleString() } still holding takings`)

  // Selling resource: the NFT on sale (resource) at 72.
  const resources = await accountsMany(live.map((m) => m.resource), 5)
  live.forEach((m, i) => {
    m.nft = resources[i] ? pk(resources[i].data, 72) : null
    m.metadata = m.nft ? metadataOf(m.nft) : null
  })
  const withNft = live.filter((m) => m.nft)
  const [metas, primaries] = await Promise.all([
    accountsMany(withNft.map((m) => m.metadata), 2),
    accountsMany(withNft.map((m) => pda(PROGRAM, Buffer.from('primary_creators'), key(m.metadata))), 2)
  ])
  const debts = []
  withNft.forEach((m, i) => {
    if (!metas[i] || metas[i].owner !== METADATA.toBase58() || metas[i].data[0] !== 4) return
    const md = decodeMetadata(metas[i].data)
    const primaryCreators = primaries[i] && primaries[i].owner === PROGRAM.toBase58() ? decodePrimaryCreators(primaries[i].data) : null
    // An open-ended market only its owner can close, so until then only the owner's own cut counts.
    for (const [wallet, raw] of cuts(m, md, primaryCreators)) if (raw > 0n && (ended(m) || wallet === m.owner)) debts.push({ m, wallet, raw })
  })
  // Each wallet withdraws once per market: its payout ticket (["payout_ticket", market, wallet]) marks it done.
  const tickets = await accountsMany(debts.map((x) => pda(PROGRAM, Buffer.from('payout_ticket'), key(x.m.market), key(x.wallet))), 5)
  const open = debts.filter((x, i) => !tickets[i])

  // Each withdrawal moves its whole cut or fails, so a market pays out only while its treasury still covers it.
  const byOwner = new Map()
  for (const m of new Set(open.map((x) => x.m))) {
    let left = m.held
    for (const x of open.filter((y) => y.m === m).sort((a, b) => (a.raw < b.raw ? -1 : 1))) {
      if (x.raw > left) continue
      left -= x.raw
      const mint = m.mint === NATIVE ? SOL : m.mint
      const k = `${ x.wallet } ${ mint }`
      const e = byOwner.get(k) || { owner: x.wallet, mint, raw: 0n, markets: 0 }
      e.raw += x.raw
      e.markets++
      byOwner.set(k, e)
    }
  }

  const list = [...byOwner.values()].filter((e) => isWallet(e.owner))
  const tokenMints = [...new Set(list.map((e) => e.mint).filter((m) => m !== SOL))]
  const [price, dec, sym, sol] = await Promise.all([prices(tokenMints), decimals(tokenMints), symbols(tokenMints), solPrice()])
  return list.filter((e) => e.mint === SOL || (dec[e.mint] != null && price[e.mint])).map((e) => {
    const isSol = e.mint === SOL
    const amount = Number(e.raw) / 10 ** (isSol ? 9 : dec[e.mint])
    const value = amount * (isSol ? sol : price[e.mint])
    return row(e.owner, 'metaplex-fixed-price', `Unwithdrawn sales from ${ plural(e.markets, 'Metaplex fixed price sale', 'Metaplex fixed price sales') }`, isSol ? 'SOL' : sym[e.mint], amount, value,
      'Your cut of NFT sales made through Metaplex\'s Fixed Price Sale program, still in the sale\'s treasury.', value, isSol ? null : e.mint)
  })
}

module.exports = { key: 'metaplex-fixed-price', scan }
