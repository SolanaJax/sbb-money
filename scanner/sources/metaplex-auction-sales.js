// Unpaid sales from Metaplex's 2021 auction storefronts (the Metaplex auction and Metaplex programs). When an auction
// ended, the winning bid stayed in the bidder's pot until someone moved it into the auction's payment account ("claim
// bid"), and from there each creator of the NFT sold (and the seller, on a resale) is paid their cut ("empty payment
// account"). Anyone may run both steps, and the money only ever goes to those wallets, as wrapped SOL. Counted per
// wallet: its cut of the winning bids still in pots and of what the payment accounts still owe, for auctions where
// every winning bid can still be claimed (the program pays nobody before that).
// Left out: prizes whose NFT metadata is no longer 679 bytes. The Metaplex program was last deployed in March 2022 and
// reads metadata only at that size; Token Metadata has since shrunk most of it (to 607 bytes), and every payout for
// such a prize fails (custom error 0x3f). Proved on a mainnet fork (November 2026): padding one shrunk metadata back
// to 679 bytes made its 67 SOL payout go through. This leaves out about 2,740 of the 2,780 SOL owed.
const { PublicKey } = require('@solana/web3.js')
const { scanProgram, accountsMany, memcmp, pk, u64, i64 } = require('../lib/rpc')
const { prices, decimals, symbols, solPrice, SOL } = require('../lib/prices')
const { isWallet, row, plural } = require('../lib/rows')

const AUCTION = 'auctxRXPeJoc4817jDhf4HbjnhEcr1cCXenosMhK5R8'
const METAPLEX = new PublicKey('p1exdMJcjVao65QdewkaZRUnU6VPSXhus9n2GzWfh98')
const VAULT = 'vau1zxA2LbssAUEF7Gpw91zMM1LvXrvpzJtmZ58rPsn'
const METADATA = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s')
const MANAGER_V1 = 7
const MANAGER_V2 = 10
const PARTICIPATION = 4
// The metadata size the Metaplex program reads (see the top).
const METADATA_LEN = 679

const key = (k) => new PublicKey(k).toBuffer()
const mplPda = (...seeds) => PublicKey.findProgramAddressSync([Buffer.from('metaplex'), ...seeds], METAPLEX)[0].toBase58()
const metadataOf = (mint) => PublicKey.findProgramAddressSync([Buffer.from('metadata'), METADATA.toBuffer(), key(mint)], METADATA)[0].toBase58()
const ticketOf = (manager, winner, item, creator, box, recipient) => mplPda(key(manager), Buffer.from(winner), Buffer.from(item), Buffer.from(creator), key(box), key(recipient))

// Auction (Borsh, no discriminator): authority 0, token mint 32, four Option<i64> times, price floor (tag + 32),
// state, bid state (tag, Vec<(bidder, u64)>, max u64). The last bid in the list is the highest.
const decodeAuction = (d) => {
  let o = 64
  const opt = () => {
    if (d[o] === 0) {
      o += 1
      return null
    }
    o += 9
    return Number(i64(d, o - 8))
  }
  const [lastBid, endedAt, , gap] = [opt(), opt(), opt(), opt()]
  const floor = d[o] === 1 ? u64(d, o + 1) : 0n
  o += 33
  const state = d[o]
  const english = d[o + 1] === 0
  const n = d.readUInt32LE(o + 2)
  o += 6
  const bids = Array.from({ length: n }, (_, i) => [pk(d, o + 40 * i), u64(d, o + 40 * i + 32)])
  return { mint: pk(d, 32), lastBid, endedAt, gap, floor, state, english, bids, max: Number(u64(d, o + 40 * n)) }
}

// The program's own end test, for an auction with an end time that nobody has marked ended: any bid placed after it
// marks it ended, so its winning bids can be claimed.
const timeIsUp = (a, now) => a.endedAt != null && (a.gap != null && a.lastBid != null ? now > a.endedAt && now > a.lastBid + a.gap : now > a.endedAt)

// Winner w (0 = highest) is the w-th bid from the end, if its bidder's bid is at or above the floor (is_winner).
const winners = (a) => {
  if (!a.english) return []
  const n = Math.min(a.bids.length, a.max)
  return Array.from({ length: n }, (_, w) => {
    const [bidder, amount] = a.bids[a.bids.length - 1 - w]
    const i = a.bids.findIndex(([k, amt]) => k === bidder && amt >= a.floor)
    return { bidder, amount, valid: i >= 0 && a.bids.length - 1 - i === w }
  })
}

// Tuple lists of (amount, run length) in safety deposit configs and the winner token tracker: the amount at winner w.
const rangeAt = (d, at, lt, n, start, w) => {
  const num = (o, t) => (t === 1 ? BigInt(d[o]) : t === 2 ? BigInt(d.readUInt16LE(o)) : t === 4 ? BigInt(d.readUInt32LE(o)) : t === 8 ? u64(d, o) : 0n)
  let from = 0n
  let o = start
  for (let i = 0; i < n; i++) {
    const [amount, length] = [num(o, at), num(o + at, lt)]
    if (BigInt(w) >= from && BigInt(w) < from + length) return amount
    from += length
    o += at + lt
  }
  return null
}

// SafetyDepositConfig: winning config type 41, amount and length widths 42 and 43, range count 44, ranges from 48,
// then Option<participation config> and Option<participation state { collected to accept payment }>.
const decodeConfig = (d) => {
  const [at, lt, n] = [d[42], d[43], d.readUInt32LE(44)]
  let o = 48 + (at + lt) * n
  if (d[o] === 1) o += 3 + (d[o + 3] === 1 ? 9 : 1)
  else o += 1
  return { type: d[41], amountFor: (w) => rangeAt(d, at, lt, n, 48, w) || 0n, collected: d[o] === 1 ? u64(d, o + 1) : null }
}

// AuctionManagerV1 (Borsh): status 161, items validated 162, then Vec<winning config state { Vec<{ primary sale
// happened, claimed }>, money pushed }>, Option<participation state>, Vec<winning config { Vec<{ box order, amount,
// type }> }>, Option<participation config { winner rule, loser rule, box order, Option<price> }>.
const decodeManagerV1 = (d) => {
  let o = 163
  const vec = (each) => {
    const n = d.readUInt32LE(o)
    o += 4
    return Array.from({ length: n }, each)
  }
  const states = vec(() => {
    const primarySale = vec(() => {
      o += 2
      return d[o - 2] === 1
    })
    o += 1
    return { primarySale, pushed: d[o - 1] === 1 }
  })
  let participation = null
  if (d[o] === 1) {
    participation = { collected: u64(d, o + 1), primarySale: d[o + 9] === 1 }
    o += 11
    o += d[o] === 1 ? 33 : 1
  } else o += 1
  const configs = vec(() => vec(() => {
    o += 3
    return d[o - 3]
  }))
  if (participation) participation.box = d[o] === 1 ? d[o + 3] : null
  return { states, configs, participation }
}

// Metadata: mint 33, then name, symbol and uri (u32 length + bytes), royalty (u16), Option<Vec<{ address, verified,
// share }>>, primary sale happened.
const decodeMetadata = (d) => {
  let o = 65
  for (let i = 0; i < 3; i++) o += 4 + d.readUInt32LE(o)
  const fee = d.readUInt16LE(o)
  const creators = []
  if (d[o + 2] === 1) {
    const n = d.readUInt32LE(o + 3)
    for (let i = 0; i < n; i++) creators.push({ address: pk(d, o + 7 + 34 * i), share: d[o + 7 + 34 * i + 33] })
    o += 7 + 34 * n
  } else o += 3
  return { fee, creators, primarySale: d[o] === 1 }
}

// calculate_owed_amount: on a first sale the creators split all of it by share; on a resale they split the royalty
// and the auction's authority (the seller) gets the rest. A prize shared with other prizes of the same winner gets
// its part of the bid.
const cut = (gross, md, primarySale, creator, parts) => {
  const num = creator == null ? (primarySale ? 10000n - BigInt(md.fee) : 0n) : primarySale ? BigInt(md.fee) : 10000n
  const mult = creator == null ? 10000n : BigInt(md.creators[creator].share) * 100n
  return num < 0n ? 0n : (gross * num * mult) / parts / 100000000n
}

const scan = async (log) => {
  const now = Date.now() / 1000
  // AuctionManagerV2: store 1, authority 33, auction 65, vault 97, accept payment 129, status 161, bids pushed 170.
  // V1 has the same head, then its own state.
  const managers = []
  for (const type of [MANAGER_V1, MANAGER_V2]) {
    const got = await scanProgram(METAPLEX.toBase58(), [memcmp(0, [type])], { offset: 0, length: type === MANAGER_V1 ? 1601 : 179 })
    for (const m of got) {
      if (m.data[161] < 2) continue
      managers.push({ am: m.pubkey, type, authority: pk(m.data, 33), auction: pk(m.data, 65), vault: pk(m.data, 97), acceptPayment: pk(m.data, 129), pushed: type === MANAGER_V2 ? u64(m.data, 170) : 0n, v1: type === MANAGER_V1 ? decodeManagerV1(m.data) : null })
    }
  }
  log(`${ managers.length.toLocaleString() } auction managers past the start`)

  // Bidder pots not yet emptied: pot token account 0, bidder 32, auction 64, emptied 96.
  const pots = new Map()
  const potAuctions = new Set()
  for (const p of await scanProgram(AUCTION, [{ dataSize: 97 }, memcmp(96, [0])], { offset: 0, length: 96 })) {
    pots.set(`${ pk(p.data, 64) } ${ pk(p.data, 32) }`, pk(p.data, 0))
    potAuctions.add(pk(p.data, 64))
  }

  const payments = await accountsMany(managers.map((m) => m.acceptPayment), 5)
  managers.forEach((m, i) => {
    const pay = payments[i]
    m.payMint = pay && pay.data.length === 165 ? pk(pay.data, 0) : null
    m.paid = m.payMint ? u64(pay.data, 64) : 0n
  })
  const maybe = managers.filter((m) => m.payMint && (m.paid > 0n || potAuctions.has(m.auction)))
  const auctionAccounts = await accountsMany(maybe.map((m) => m.auction), 5)
  const live = []
  maybe.forEach((m, i) => {
    const acc = auctionAccounts[i]
    if (!acc || acc.owner !== AUCTION) return
    const a = decodeAuction(acc.data)
    if (m.payMint !== a.mint) return
    const won = winners(a).map((w, idx) => ({ ...w, idx, potToken: pots.get(`${ m.auction } ${ w.bidder }`) || null }))
    const unclaimed = won.filter((w) => w.valid && w.potToken)
    if (m.paid === 0n && !unclaimed.length) return
    live.push({ ...m, a, won, unclaimed })
  })

  // Every winning bid must be in the payment account before it pays anyone: claimed already, or claimable now (the
  // auction has ended, or its time is up), with the pot's token account still there.
  const potTokens = await accountsMany(live.flatMap((m) => m.unclaimed.map((w) => w.potToken)), 5)
  let t = 0
  for (const m of live) {
    for (const w of m.unclaimed) {
      const acc = potTokens[t++]
      w.held = acc && acc.data.length === 165 && pk(acc.data, 0) === m.a.mint && pk(acc.data, 32) === m.auction ? u64(acc.data, 64) : null
    }
  }
  const claimable = (m) => m.unclaimed.every((w) => w.held != null) && (!m.unclaimed.length || m.a.state === 2 || (m.a.state === 1 && timeIsUp(m.a, now)))
  const allIn = (m) => m.type === MANAGER_V2
    ? m.won.every((w) => w.valid) && m.pushed + BigInt(m.unclaimed.length) === BigInt(m.won.length)
    : m.won.every((w) => m.v1.states[w.idx] && (m.v1.states[w.idx].pushed || (w.valid && w.potToken)))
  const payable = live.filter((m) => claimable(m) && allIn(m))
  log(`${ live.length.toLocaleString() } auctions with money in them, ${ payable.length.toLocaleString() } of them can still pay out`)

  // The vault's prizes (safety deposit boxes: vault 1, token mint 33, order 97), each prize's config and metadata,
  // the winner token tracker, and every payout ticket (recipient 1, amount paid 33).
  const boxesByVault = new Map()
  const wanted = new Set(payable.map((m) => m.vault))
  for (const b of await scanProgram(VAULT, [{ dataSize: 98 }, memcmp(0, [1])], { offset: 0, length: 98 })) {
    const vault = pk(b.data, 1)
    if (!wanted.has(vault)) continue
    if (!boxesByVault.has(vault)) boxesByVault.set(vault, [])
    boxesByVault.get(vault).push({ box: b.pubkey, mint: pk(b.data, 33), order: b.data[97] })
  }
  const tickets = new Map()
  for (const p of await scanProgram(METAPLEX.toBase58(), [{ dataSize: 41 }, memcmp(0, [5])], { offset: 33, length: 8 })) tickets.set(p.pubkey, u64(p.data, 0))

  for (const m of payable) m.boxes = boxesByVault.get(m.vault) || []
  const v2 = payable.filter((m) => m.type === MANAGER_V2)
  const configKeys = v2.flatMap((m) => m.boxes.map((b) => mplPda(METAPLEX.toBuffer(), key(m.am), key(b.box))))
  const mints = [...new Set(payable.flatMap((m) => m.boxes.map((b) => b.mint)))]
  const [configs, trackers, metas] = await Promise.all([
    accountsMany(configKeys, 2),
    accountsMany(v2.map((m) => mplPda(METAPLEX.toBuffer(), key(m.am), Buffer.from('totals'))), 1),
    accountsMany(mints.map(metadataOf), 2)
  ])
  const metaOf = new Map()
  mints.forEach((mint, i) => {
    if (metas[i] && metas[i].owner === METADATA.toBase58() && metas[i].data[0] === 4 && metas[i].data.length === METADATA_LEN) metaOf.set(mint, decodeMetadata(metas[i].data))
  })
  let c = 0
  v2.forEach((m, i) => {
    for (const b of m.boxes) {
      const acc = configs[c++]
      b.config = acc && acc.data[0] === 9 ? decodeConfig(acc.data) : null
    }
    const tr = trackers[i]
    m.typesFor = (w) => (tr && tr.data[0] === 12 ? rangeAt(tr.data, tr.data[1], tr.data[2], tr.data.readUInt32LE(3), 7, w) : null)
  })

  // What each wallet is owed by one prize of one winner (or of the participation sales), less what its payout tickets
  // show was paid already. A ticket's address carries the prize's place in the winner's list, so all are tried.
  const owed = (m, gross, box, md, primarySale, parts, winner, items) => {
    const out = []
    const payees = [...md.creators.map((cr, i) => [cr.address, i]), [m.authority, null]]
    for (const [recipient, creator] of payees) {
      const due = cut(gross, md, primarySale, creator, parts)
      if (due <= 0n) continue
      let done = 0n
      for (const item of items) done += tickets.get(ticketOf(m.am, winner, item, creator == null ? 'auctioneer' : String(creator), box.box, recipient)) || 0n
      if (due > done) out.push([recipient, due - done])
    }
    return out
  }

  const byOwner = new Map()
  let stuck = 0n
  for (const m of payable) {
    const debts = []
    const byOrder = new Map(m.boxes.map((b) => [b.order, b]))
    for (const w of m.won) {
      if (m.type === MANAGER_V2) {
        const parts = m.typesFor(w.idx)
        const prizes = m.boxes.filter((b) => b.config && b.config.type !== PARTICIPATION && b.config.amountFor(w.idx) > 0n)
        if (!parts || !prizes.length) continue
        const items = Array.from({ length: Math.max(prizes.length, Number(parts)) }, (_, j) => String(j))
        for (const b of prizes) {
          const md = metaOf.get(b.mint)
          if (md) debts.push(...owed(m, w.amount, b, md, md.primarySale, parts, String(w.idx), items))
        }
      } else {
        const config = m.v1.configs[w.idx] || []
        const items = config.map((_, j) => String(j))
        config.forEach((order, j) => {
          const b = byOrder.get(order)
          const md = b && metaOf.get(b.mint)
          if (md) debts.push(...owed(m, w.amount, b, md, !!m.v1.states[w.idx].primarySale[j], BigInt(config.length), String(w.idx), [items[j]]))
        })
      }
    }
    const part = m.type === MANAGER_V2
      ? m.boxes.filter((b) => b.config && b.config.type === PARTICIPATION && b.config.collected).map((b) => [b, b.config.collected, null])
      : m.v1.participation && m.v1.participation.box != null && byOrder.get(m.v1.participation.box) ? [[byOrder.get(m.v1.participation.box), m.v1.participation.collected, m.v1.participation.primarySale]] : []
    for (const [b, collected, primarySale] of part) {
      const md = metaOf.get(b.mint)
      if (md) debts.push(...owed(m, collected, b, md, primarySale == null ? md.primarySale : primarySale, 1n, 'participation', ['0']))
    }
    // Each payout moves its whole amount or fails, first come, first served. Where a resale's royalty rules now owe the
    // seller more than is there (the creators were paid as for a first sale), that payout can never go through; where
    // the rest still add up to more than is there, each gets its share of it.
    const there = m.paid + m.unclaimed.reduce((s, w) => s + w.held, 0n)
    const fits = debts.filter(([, raw]) => raw <= there)
    const total = fits.reduce((s, [, raw]) => s + raw, 0n)
    if (total > there) stuck += total - there
    for (const [recipient, raw] of fits) {
      const k = `${ recipient } ${ m.a.mint }`
      const e = byOwner.get(k) || { owner: recipient, mint: m.a.mint, raw: 0n, auctions: new Set() }
      e.raw += total > there ? (raw * there) / total : raw
      e.auctions.add(m.am)
      byOwner.set(k, e)
    }
  }
  if (stuck > 0n) log(`${ Number(stuck).toLocaleString() } base units owed beyond what payment accounts hold, scaled down`)

  const list = [...byOwner.values()].filter((e) => isWallet(e.owner) && e.raw > 0n)
  const tokenMints = [...new Set(list.map((e) => e.mint).filter((m) => m !== SOL))]
  const [price, dec, sym, sol] = await Promise.all([prices(tokenMints), decimals(tokenMints), symbols(tokenMints), solPrice()])
  return list.filter((e) => e.mint === SOL || (dec[e.mint] != null && price[e.mint])).map((e) => {
    const isSol = e.mint === SOL
    const amount = Number(e.raw) / 10 ** (isSol ? 9 : dec[e.mint])
    const value = amount * (isSol ? sol : price[e.mint])
    return row(e.owner, 'metaplex-auction-sales', `Unpaid sales from ${ plural(e.auctions.size, 'Metaplex auction', 'Metaplex auctions') }`, isSol ? 'SOL' : sym[e.mint], amount, value,
      'Your cut of winning bids from 2021 Metaplex storefront auctions that was never paid out. Settling the auction pays it to your wallet.', value, isSol ? null : e.mint)
  })
}

module.exports = { key: 'metaplex-auction-sales', scan }
