// Token prices from Jupiter (as the site uses), decimals from the mints themselves, and symbols from Helius's asset
// API (1,000 a call on the same key). Jupiter's free API rate-limits hard, so its calls are spaced out and retried
// until they answer; a price is only ever missing because Jupiter has none. Prices and liquidity are cached on disk
// (out/prices.json) for 6 hours, so a rerun does not ask again.
const fs = require('node:fs')
const path = require('node:path')
const { rpc, accounts, sleep } = require('./rpc')

const SOL = 'So11111111111111111111111111111111111111112'
const CACHE_FILE = path.join(__dirname, '..', 'out', 'prices.json')
const CACHE_HOURS = 6
const saved = fs.existsSync(CACHE_FILE) ? JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) : {}
const fresh = Object.entries(saved).filter(([, v]) => Date.now() - v.at < CACHE_HOURS * 3600e3)
// mint -> { price, liquidity, at }: price in USD per whole token (null where Jupiter has none), liquidity in USD.
const priceCache = new Map(fresh)
// Several scans may run at once: merge with what is on disk, then swap the file in whole, so none overwrites another.
const saveCache = () => {
  let disk = {}
  try { disk = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) } catch (e) { disk = {} }
  const tmp = `${ CACHE_FILE }.${ process.pid }.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ ...disk, ...Object.fromEntries(priceCache) }))
  fs.renameSync(tmp, CACHE_FILE)
}
const decimalsCache = new Map()
const symbolCache = new Map()

// One Jupiter call at a time, at least 1.1s apart.
let lastCall = 0
let queue = Promise.resolve()
const jupiter = (url) => (queue = queue.then(async () => {
  for (let attempt = 0; ; attempt++) {
    await sleep(Math.max(0, lastCall + 1100 - Date.now()))
    lastCall = Date.now()
    const r = await fetch(url).catch(() => null)
    if (r && r.ok) return r.json()
    if (attempt >= 15) throw new Error(`Jupiter kept failing (${ r ? r.status : 'network' }) for ${ url.slice(0, 80) }`)
    await sleep(Math.min(60000, 3000 * (attempt + 1)))
  }
}))

// USD price per whole token, or null where Jupiter has none.
const prices = async (mints) => {
  const todo = [...new Set(mints)].filter((m) => !priceCache.has(m))
  for (let i = 0; i < todo.length; i += 50) {
    const batch = todo.slice(i, i + 50)
    const body = await jupiter(`https://lite-api.jup.ag/price/v3?ids=${ batch.join(',') }`)
    for (const m of batch) priceCache.set(m, { price: body[m] && body[m].usdPrice ? body[m].usdPrice : null, liquidity: body[m] ? body[m].liquidity || 0 : 0, at: Date.now() })
    saveCache()
  }
  return Object.fromEntries([...new Set(mints)].map((m) => [m, priceCache.get(m).price]))
}

// USD liquidity Jupiter reports for each token: about how much of it the market can take.
const liquidity = async (mints) => {
  await prices(mints)
  return Object.fromEntries([...new Set(mints)].map((m) => [m, priceCache.get(m).liquidity]))
}

const decimals = async (mints) => {
  const todo = [...new Set(mints)].filter((m) => !decimalsCache.has(m))
  const got = await accounts(todo)
  todo.forEach((m, i) => decimalsCache.set(m, got[i] && got[i].data.length >= 45 ? got[i].data[44] : null))
  return Object.fromEntries([...new Set(mints)].map((m) => [m, decimalsCache.get(m)]))
}

const solPrice = async () => (await prices([SOL]))[SOL]

// Jupiter's verified token list, fetched once.
let verifiedList = null
const verified = async () => (verifiedList ||= jupiter('https://lite-api.jup.ag/tokens/v2/tag?query=verified').then((list) => new Set(list.map((t) => t.id))))

// Symbols from token metadata via Helius; a shortened mint where a token has none. A token not on Jupiter's verified
// list gets its shortened mint after the symbol too, so a fake "USDC" or "SOL" cannot pass for the real one.
const symbols = async (mints) => {
  const ok = await verified()
  const todo = [...new Set(mints)].filter((m) => !symbolCache.has(m))
  for (let i = 0; i < todo.length; i += 1000) {
    const batch = todo.slice(i, i + 1000)
    const assets = await rpc('getAssetBatch', { ids: batch }).catch(() => [])
    for (const a of assets || []) {
      const symbol = a && ((a.token_info && a.token_info.symbol) || (a.content && a.content.metadata && a.content.metadata.symbol))
      if (symbol && symbol.trim()) symbolCache.set(a.id, symbol.trim())
    }
    for (const m of batch) if (!symbolCache.has(m)) symbolCache.set(m, `${ m.slice(0, 4) }…${ m.slice(-4) }`)
  }
  const short = (m) => `${ m.slice(0, 4) }…${ m.slice(-4) }`
  return Object.fromEntries([...new Set(mints)].map((m) => {
    const s = symbolCache.get(m)
    return [m, ok.has(m) || s === short(m) ? s : `${ s } (${ short(m) })`]
  }))
}

module.exports = { prices, liquidity, decimals, solPrice, symbols, SOL }
