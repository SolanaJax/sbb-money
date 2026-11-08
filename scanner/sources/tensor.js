// SOL deposited on Tensor for NFT bids and never taken back: margin accounts (a shared bidding balance) and the SOL
// escrow of each bid or trade pool. Its owner can withdraw it at any time; a bid that never filled leaves it there.
const { scanProgram, rpc, memcmp, pk } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { solPrice } = require('../lib/prices')
const { isWallet, row, tally } = require('../lib/rows')

const PROGRAM = 'TSWAPaqyCSx2KABk68Shruf4rp7CxcNi8hAsbdwmHbN'
// Pool: discriminator, version, bump, escrow bump, created (19 bytes), then a config whose last field is an optional
// u16, so the TSwap key after it starts at 39 (none) or 41 (some). Owner and SOL escrow follow at +32 and +96.
const TSWAP_AT = [39, 41]

const rentFor = async (space) => rpc('getMinimumBalanceForRentExemption', [space])

const scan = async (log) => {
  const t = tally()
  const margins = await scanProgram(PROGRAM, [memcmp(0, discriminator('MarginAccount'))], { offset: 0, length: 40 })
  if (margins.length) {
    const { space } = (await rpc('getAccountInfo', [margins[0].pubkey, { encoding: 'base64', dataSlice: { offset: 0, length: 0 } }])).value
    const rent = await rentFor(space)
    for (const m of margins) if (m.lamports > rent) t.add(pk(m.data, 8), m.lamports - rent)
  }
  const escrows = await scanProgram(PROGRAM, [memcmp(0, discriminator('SolEscrow'))])
  const escrowRent = await rentFor(8)
  const extra = new Map(escrows.map((e) => [e.pubkey, e.lamports - escrowRent]).filter(([, l]) => l > 0))
  const pools = await scanProgram(PROGRAM, [memcmp(0, discriminator('Pool'))], { offset: 0, length: 41 + 128 })
  let matched = 0
  for (const p of pools) {
    for (const at of TSWAP_AT) {
      const escrow = pk(p.data, at + 96)
      if (!extra.has(escrow)) continue
      t.add(pk(p.data, at + 32), extra.get(escrow))
      matched++
      break
    }
  }
  log(`${ margins.length.toLocaleString() } margin accounts, ${ pools.length.toLocaleString() } pools, ${ extra.size.toLocaleString() } escrows holding SOL (${ matched.toLocaleString() } matched to their pool)`)
  const sol = await solPrice()
  return t.entries().filter(([owner]) => isWallet(owner)).map(([owner, { lamports }]) => row(owner, 'tensor',
    'SOL deposited for NFT bids on Tensor', 'SOL', lamports / 1e9, (lamports / 1e9) * sol))
}

module.exports = { key: 'tensor', scan }
