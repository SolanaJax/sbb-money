// Creator fees from Raydium LaunchLab (the launchpad behind bonk.fun and others) nobody collected. Trades of a coin
// launched there pay a cut to its creator, kept in a token account of the LaunchLab program per creator and quote token
// (PDA [creator, quote mint]), and coins that moved on to a Raydium pool keep paying into it. The creator can take it out
// at any time ("claim_creator_fee"; Raydium's LaunchLab page and bonk.fun have a button for it). Counted: creators that
// are wallets with no transaction for a year, so they claimed nothing for a year (a claim is signed by the creator).
const { PublicKey } = require('@solana/web3.js')
const { rpc, scanProgram, pool, memcmp, pk } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols, SOL } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = new PublicKey('LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj')
const TOKEN_PROGRAMS = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']
const IDLE_DAYS = 365

const scan = async (log) => {
  // Every creator fee vault is a token account whose authority is the PDA ['creator_fee_vault_auth_seed'].
  const auth = PublicKey.findProgramAddressSync([Buffer.from('creator_fee_vault_auth_seed')], PROGRAM)[0].toBase58()
  const vaults = new Map()
  for (const programId of TOKEN_PROGRAMS) {
    const got = await rpc('getTokenAccountsByOwner', [auth, { programId }, { encoding: 'jsonParsed' }])
    for (const a of got.value) {
      const info = a.account.data.parsed.info
      if (info.tokenAmount.amount !== '0') vaults.set(a.pubkey, { mint: info.mint, raw: BigInt(info.tokenAmount.amount) })
    }
  }
  // PoolState from 237: quote mint 237..269, creator 333..365. Each creator's vault for a quote mint is the PDA
  // [creator, quote mint].
  const pairs = new Set()
  await scanProgram(PROGRAM.toBase58(), [memcmp(0, discriminator('PoolState'))], { offset: 237, length: 128 }, (page) => {
    for (const a of page) pairs.add(`${ pk(a.data, 96) } ${ pk(a.data, 0) }`)
  })
  const owed = []
  for (const p of pairs) {
    const [creator, mint] = p.split(' ')
    if (!isWallet(creator)) continue
    const vault = PublicKey.findProgramAddressSync([new PublicKey(creator).toBuffer(), new PublicKey(mint).toBuffer()], PROGRAM)[0].toBase58()
    const v = vaults.get(vault)
    if (v) owed.push({ creator, mint, raw: v.raw })
  }
  log(`${ vaults.size.toLocaleString() } creator fee vaults holding fees, ${ owed.length.toLocaleString() } of them a wallet's`)

  const mints = [...new Set(owed.map((o) => o.mint))]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  const worth = (o) => (price[o.mint] && dec[o.mint] != null ? Number(o.raw) / 10 ** dec[o.mint] * price[o.mint] : 0)
  const total = new Map()
  for (const o of owed) total.set(o.creator, (total.get(o.creator) || 0) + worth(o))
  const wallets = [...total.keys()].filter((w) => total.get(w) >= 1)
  const last = await pool(wallets, 8, (w) => rpc('getSignaturesForAddress', [w, { limit: 1 }]).then((s) => (s[0] ? s[0].blockTime || 0 : 0), () => null))
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  const idle = new Set(wallets.filter((w, i) => last[i] !== null && last[i] < cutoff))
  log(`${ wallets.length.toLocaleString() } creators owed $1 or more, ${ idle.size.toLocaleString() } with no transaction for a year`)
  return owed.filter((o) => idle.has(o.creator) && worth(o) > 0).map((o) => {
    const amount = Number(o.raw) / 10 ** dec[o.mint]
    const token = o.mint === SOL ? 'SOL' : sym[o.mint]
    return row(o.creator, 'launchlab-creator-fees', `Raydium LaunchLab creator fees in ${ token }`, token, amount, worth(o),
      'Trading fees from coins this wallet launched on Raydium LaunchLab (bonk.fun and others), never claimed. Claiming pays them to the wallet.',
      worth(o), o.mint === SOL ? null : o.mint)
  })
}

module.exports = { key: 'launchlab-creator-fees', scan }
