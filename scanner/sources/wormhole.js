// Wormhole (Portal) token transfers into Solana that were never finished. A transfer is two steps: send on the other
// chain, then redeem on Solana with the signed message (VAA). Until someone redeems it, the tokens wait in the bridge;
// the redeem can be done at any time, and pays the recipient. Transfers come from Wormholescan's public API (it only
// knows of completions since about 2023, so each one is checked on-chain: a redeemed transfer leaves a claim account).
// Transfers from the last 30 days are left out, as they may still be on their way.
const fs = require('node:fs')
const path = require('node:path')
const { PublicKey } = require('@solana/web3.js')
const bs58 = require('bs58')
const { accountsMany, pool, pk, sleep } = require('../lib/rpc')
const { prices, decimals, symbols } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const BRIDGE = new PublicKey('wormDTUJ6AWPNvk59vGQbDvGJmqbDTdgWgAqcLBCgUb')
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const API = 'https://api.wormholescan.io/api/v1/operations'
const START = Date.parse('2021-08-01T00:00:00Z')
const WEEK = 7 * 86400e3

// A hung or cut-off answer is retried like a failed one.
const get = async (url) => {
  for (let attempt = 0; attempt < 8; attempt++) {
    const r = await fetch(url, { signal: AbortSignal.timeout(60000) }).catch(() => null)
    const body = r && r.ok ? await r.json().catch(() => null) : null
    if (body) return body
    await sleep(2000 * (attempt + 1))
  }
  throw new Error(`Wormholescan kept failing for ${ url }`)
}

// Every transfer into Solana in one week, page by page (the API allows 100 a page and 7 days a query). Weeks read are
// kept in out/wormhole-weeks/, so a run that stops can carry on where it was.
const CACHE = path.join(__dirname, '..', 'out', 'wormhole-weeks')
const keep = (o) => ({
  emitterAddress: o.emitterAddress, emitterChain: o.emitterChain, sequence: o.sequence,
  sourceChain: o.sourceChain && { timestamp: o.sourceChain.timestamp },
  content: o.content && { standarizedProperties: o.content.standarizedProperties }
})
const week = async (from) => {
  const file = path.join(CACHE, `${ from }.json`)
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'))
  const out = await readWeek(from)
  fs.mkdirSync(CACHE, { recursive: true })
  fs.writeFileSync(file, JSON.stringify(out))
  return out
}
const readWeek = async (from) => {
  const out = []
  for (let page = 0; ; page++) {
    const r = await get(`${ API }?targetChain=1&appId=PORTAL_TOKEN_BRIDGE&pageSize=100&page=${ page }&from=${ new Date(from).toISOString() }&to=${ new Date(from + WEEK).toISOString() }`)
    const ops = r.operations || []
    for (const o of ops) if (!o.targetChain || o.targetChain.status !== 'completed') out.push(keep(o))
    if (ops.length < 100) return out
  }
}

const u16be = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b }
const u64be = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b }
// A token address as 32 bytes: EVM addresses are hex and left-padded, Solana ones base58.
const bytes32 = (a) => {
  if (!a) return null
  if (a.startsWith('0x')) return Buffer.concat([Buffer.alloc(32), Buffer.from(a.slice(2), 'hex')]).subarray(-32)
  try { const b = Buffer.from(bs58.decode(a)); return b.length === 32 ? b : null } catch (e) { return null }
}
const claimOf = (o) => PublicKey.findProgramAddressSync([Buffer.from(o.emitterAddress.hex, 'hex'), u16be(o.emitterChain), u64be(o.sequence)], BRIDGE)[0].toBase58()
const mintOf = (p) => {
  const address = bytes32(p.tokenAddress)
  if (!address) return null
  if (p.tokenChain === 1) return bs58.encode(address)
  return PublicKey.findProgramAddressSync([Buffer.from('wrapped'), u16be(p.tokenChain), address], BRIDGE)[0].toBase58()
}

const scan = async (log) => {
  const weeks = []
  for (let t = START; t < Date.now() - 30 * 86400e3; t += WEEK) weeks.push(t)
  let done = 0
  const found = (await pool(weeks, 4, async (w) => {
    const ops = await week(w)
    done++
    if (done % 20 === 0) log(`${ done } of ${ weeks.length } weeks read`)
    return ops
  })).flat().filter((o) => o.content && o.content.standarizedProperties && o.content.standarizedProperties.toChain === 1)
  log(`${ found.length.toLocaleString() } transfers into Solana not marked complete; checking each on-chain`)

  const claims = await accountsMany(found.map(claimOf), 5)
  const open = found.filter((o, i) => !claims[i])
  const items = open.map((o) => ({ o, p: o.content.standarizedProperties, mint: mintOf(o.content.standarizedProperties) })).filter((x) => x.mint && x.p.toAddress)
  log(`${ open.length.toLocaleString() } never redeemed`)

  // Redeeming pays into the token account named in the transfer, so it only counts while that account still exists for
  // this token; its owner is the wallet.
  const recipients = await accountsMany(items.map((x) => x.p.toAddress), 5)
  const mints = [...new Set(items.map((x) => x.mint))]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  const rows = []
  items.forEach((x, i) => {
    const r = recipients[i]
    if (!r || r.owner !== TOKEN || r.data.length < 64 || pk(r.data, 0) !== x.mint) return
    const owner = pk(r.data, 32)
    if (!isWallet(owner) || dec[x.mint] == null || !price[x.mint]) return
    // Wormhole carries amounts with at most 8 decimals.
    const amount = Number(x.p.amount) / 10 ** Math.min(dec[x.mint], 8)
    const value = amount * price[x.mint]
    rows.push(row(owner, 'wormhole', `Unfinished Wormhole transfer from chain ${ x.p.fromChain }, sent ${ (x.o.sourceChain && x.o.sourceChain.timestamp || '').slice(0, 10) }`, sym[x.mint], amount, value, '', value, x.mint))
  })
  return rows
}

module.exports = { key: 'wormhole', scan }
