// Turns the sources' rows (out/<source>.json) into data v2 can search, in the site's own format: v2/lookup-extra/xx.json
// keyed by SHA-256 of the address (2 hex chars pick the file, the next 30 are the key), each row
// [protocol, position, token, amount, value, note, can come back]. Also writes v2/meta-extra.json with the totals, and
// compares them with the site's own data (downloads/live-3/lookup/) so a wallet in both is counted once.
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { SOURCES } = require('./run')

const OUT = path.join(__dirname, 'out')
const V2 = path.join(__dirname, '..', 'v2')
const SITE = path.join(__dirname, '..', 'downloads', 'live-3', 'lookup')
// Sources Jupiter's portfolio (jup.ag/portfolio) also shows, ours and the site's, found by opening it for sample wallets
// of every source (tools/jup-check.cjs). They are indexed like the rest, and totalled apart so the site can say how much
// Jupiter does not show. Must match `elsewhere` and `elsewhereRows` in v2/shared.js.
const ELSEWHERE = new Set(['01-exchange', 'jupiter-lo-v1', 'lido', 'magic-eden', 'marinade-tickets', 'ratex', 'realms', 'stake-inactive', 'streamflow', 'tensor', 'tribeca', 'raydium-farms', 'raydium-staking', 'quarry-other', 'mercurial', 'sandglass', 'sharky', 'citrus', 'pump-creator-fees', 'meteora-lock-fees', 'aurory-staking', 'star-atlas-atlas-staking', 'star-atlas-polis-locker', 'orca-whirlpool-idle', 'raydium-clmm-idle', 'meteora-dlmm-idle', 'meteora-damm-v2-idle'])
// Where Jupiter shows only some of a source's rows, by position.
const ELSEWHERE_ROWS = {
  saber: /^LP (held in wallet|staked in Quarry|in a Quarry merge-miner) — /,
  hubble: /^(Collateral \(no loan\)|Loan collateral|USDH in the stability pool)$/,
  'magic-eden-pools': /^SOL in [\d,]+ Magic Eden pools? idle/,
  'meteora-dbc-fees': /^Meteora launch curve creator fees/
}
const rowElsewhere = (protocol, position) => ELSEWHERE.has(protocol) || (ELSEWHERE_ROWS[protocol] ? ELSEWHERE_ROWS[protocol].test(position) : false)
// Sources the site's own data has too (it added Hubble on 2026-11-05). Our row is dropped where the site has the same
// position and token for that wallet, so only what it lacks is added. Tokens match on their first word ("BTC (Sollet)").
const SHARED = new Set(['hubble'])
const sharedKey = (key, protocol, position, token) => `${ key } ${ protocol } ${ position } ${ token.split(' ')[0] }`
// Indexed, so a search shows it, but kept out of the headline figures: idle stake is mostly institutions parking SOL on
// purpose (about 10 accounts of 1.07M SOL each), and would be 98% of the total; RAY staking is a live pool ($74M).
const NOT_IN_TOTALS = new Set(['stake-inactive', 'raydium-staking'])
const MIN_USD = 1

const usd = (n) => '$' + Math.round(n).toLocaleString('en-US')
const keyOf = (address) => {
  const hex = crypto.createHash('sha256').update(address).digest('hex')
  return [hex.slice(0, 2), hex.slice(2, 32)]
}

// Sealed to the address the way the site seals recover/ (AES-GCM, key SHA-256 of a prefix and the address, "iv.body" in
// base64), so only someone who types the address can read it. The IV comes from the address and the content: a
// rebuild with nothing new writes the same file, and different content never shares an IV.
const NONCES_PREFIX = 'sbb-nonces-v1:'
const seal = (address, value) => {
  const text = JSON.stringify(value)
  const iv = crypto.createHash('sha256').update(address + text).digest().subarray(0, 12)
  const cipher = crypto.createCipheriv('aes-256-gcm', crypto.createHash('sha256').update(NONCES_PREFIX + address).digest(), iv)
  return `${ iv.toString('base64') }.${ Buffer.concat([cipher.update(text), cipher.final(), cipher.getAuthTag()]).toString('base64') }`
}

// The index is rebuilt from scratch, so a missing source would drop out of it: stop instead.
const load = () => {
  const missing = SOURCES.filter((key) => !fs.existsSync(path.join(OUT, `${ key }.json`)))
  if (missing.length) throw new Error(`no out/<key>.json for ${ missing.join(', ') }: run them first (node --env-file=../.env run.js ${ missing.join(' ') })`)
  return SOURCES.flatMap((key) => JSON.parse(fs.readFileSync(path.join(OUT, `${ key }.json`), 'utf8')))
}

// A token no market could absorb is counted only up to what its market can take, as the site does for thin pool
// tokens: every row of that token is scaled down by the same share. Sources kept out of the totals do not use up a
// market's room (RAY staking would otherwise shrink every other source's RAY).
const capThinTokens = (rows) => {
  const cache = JSON.parse(fs.readFileSync(path.join(OUT, 'prices.json'), 'utf8'))
  // A token with no entry would count as one no market can take, and its rows would drop out: stop instead.
  const stale = [...new Set(rows.filter((r) => r.mint && !cache[r.mint]).map((r) => r.protocol))]
  if (stale.length) throw new Error(`out/prices.json has no liquidity for some tokens of ${ stale.join(', ') }: run them again first (node --env-file=../.env run.js ${ stale.join(' ') })`)
  const total = {}
  const seen = new Set()
  for (const r of rows) {
    if (!r.mint || NOT_IN_TOTALS.has(r.protocol) || (r.shareKey && seen.has(r.shareKey))) continue
    if (r.shareKey) seen.add(r.shareKey)
    total[r.mint] = (total[r.mint] || 0) + r.value
  }
  const capped = new Set()
  for (const r of rows) {
    if (!r.mint) continue
    const share = Math.min(1, cache[r.mint].liquidity / total[r.mint])
    if (share < 1) {
      r.backed = Math.min(r.backed, r.value * share)
      r.thin = true
      capped.add(r.mint)
    }
  }
  return capped.size
}

const siteKeys = () => {
  const keys = new Set()
  const shared = new Set()
  // Per protocol, for v2's sources page (meta-extra.json allSources, with the added sources).
  const bySource = {}
  let usdTotal = 0
  let hiddenUsd = 0
  let bad = 0
  for (let i = 0; i < 256; i++) {
    const name = i.toString(16).padStart(2, '0')
    try {
      const shard = JSON.parse(fs.readFileSync(path.join(SITE, `${ name }.json`), 'utf8'))
      for (const [k, rows] of Object.entries(shard)) {
        keys.add(`${ name }${ k }`)
        for (const r of rows) {
          const s = bySource[r[0]] ||= { usd: 0, hidden: 0, wallets: new Set() }
          s.usd += r[6]
          s.wallets.add(`${ name }${ k }`)
          usdTotal += r[6]
          if (!rowElsewhere(r[0], r[1])) {
            hiddenUsd += r[6]
            s.hidden += r[6]
          }
          if (SHARED.has(r[0])) shared.add(sharedKey(`${ name }${ k }`, r[0], r[1], r[2]))
        }
      }
    } catch (e) {
      bad++
    }
  }
  return { keys, shared, bySource, usdTotal, hiddenUsd, bad }
}

// All 256 files, {} where no wallet has rows: the host answers a missing file with its HTML page, not a 404.
const writeShards = (name, shards) => {
  const dir = path.join(V2, name)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  for (let i = 0; i < 256; i++) {
    const shard = i.toString(16).padStart(2, '0')
    fs.writeFileSync(path.join(dir, `${ shard }.json`), JSON.stringify(shards[shard] || {}))
  }
}

const run = () => {
  const site = siteKeys()
  if (site.bad) throw new Error(`${ site.bad } of the site's 256 lookup files in ${ SITE } could not be read`)
  const rows = load().filter((r) => r.value >= MIN_USD && !site.shared.has(sharedKey(keyOf(r.owner).join(''), r.protocol, r.position, r.token)))
  const capped = capThinTokens(rows)

  const shards = {}
  const bySource = {}
  const wallets = new Set()
  // A shared holding (a multisig vault every member sees) counts once.
  const counted = new Set()
  for (const r of rows) {
    // Capped below what the page shows (it hides rows that round to $0): neither indexed nor counted.
    if (Math.round(r.backed) < 1) continue
    const [shard, key] = keyOf(r.owner)
    // Each source explains itself once in v2's protocol text, so only short, row-specific notes are kept. A capped
    // row's note starts with "Little traded" (app.js finds these rows by it), then its own note.
    const own = r.note && r.note.length <= 70 ? r.note : ''
    const note = r.thin ? 'Little traded: counted only up to what its market can take.' + (own ? ' ' + own : '') : own
    ;((shards[shard] ||= {})[key] ||= []).push([r.protocol, r.position, r.token, +r.amount.toPrecision(10), Math.round(r.value), note, Math.round(r.backed)])
    const s = bySource[r.protocol] ||= { usd: 0, hidden: 0, wallets: new Set() }
    if (!r.shareKey || !counted.has(r.shareKey)) {
      s.usd += r.backed
      if (!rowElsewhere(r.protocol, r.position)) s.hidden += r.backed
    }
    if (r.shareKey) counted.add(r.shareKey)
    s.wallets.add(`${ shard }${ key }`)
    if (!NOT_IN_TOTALS.has(r.protocol)) wallets.add(`${ shard }${ key }`)
  }

  // Each indexed wallet's durable nonce accounts (out/durable-nonces-accounts.json, from the durable-nonces source), for
  // v2's button, which cannot find them by itself: v2/nonces/xx.json, keyed like lookup-extra, only for wallets with a
  // durable-nonces row in the index. The page checks each on chain before using it. Sealed: each nonce account names
  // its owner on chain, so a list in the clear would list these wallets.
  const held = JSON.parse(fs.readFileSync(path.join(OUT, 'durable-nonces-accounts.json'), 'utf8'))
  const nonceShards = {}
  for (const r of rows) {
    if (r.protocol !== 'durable-nonces' || !held[r.owner]) continue
    const [shard, key] = keyOf(r.owner)
    ;(nonceShards[shard] ||= {})[key] = seal(r.owner, held[r.owner])
  }
  writeShards('lookup-extra', shards)
  writeShards('nonces', nonceShards)

  const counts = Object.entries(bySource).filter(([k]) => !NOT_IN_TOTALS.has(k))
  const mainUsd = counts.reduce((s, [, v]) => s + v.usd, 0)
  const mainHidden = counts.reduce((s, [, v]) => s + v.hidden, 0)
  const newWallets = [...wallets].filter((k) => !site.keys.has(k)).length
  const combinedWallets = new Set([...site.keys, ...wallets]).size
  const meta = {
    builtAt: new Date().toISOString(),
    sources: Object.fromEntries(Object.entries(bySource).map(([k, v]) => [k, { canComeBackUsd: Math.round(v.usd), notOnJupiterUsd: Math.round(v.hidden), wallets: v.wallets.size, ...(NOT_IN_TOTALS.has(k) && { notInTotals: true }) }])),
    allSources: Object.fromEntries(Object.keys({ ...site.bySource, ...bySource }).map((k) => {
      const parts = [site.bySource[k], bySource[k]].filter(Boolean)
      const wallets = new Set(parts.flatMap((v) => [...v.wallets])).size
      return [k, { canComeBackUsd: Math.round(parts.reduce((s, v) => s + v.usd, 0)), notOnJupiterUsd: Math.round(parts.reduce((s, v) => s + v.hidden, 0)), wallets, ...(NOT_IN_TOTALS.has(k) && { notInTotals: true }) }]
    })),
    canComeBackUsd: Math.round(mainUsd),
    hiddenUsd: Math.round(mainHidden),
    wallets: wallets.size,
    walletsNotInSiteData: newWallets,
    combined: { canComeBackUsd: Math.round(mainUsd + site.usdTotal), hiddenUsd: Math.round(mainHidden + site.hiddenUsd), wallets: combinedWallets }
  }
  fs.writeFileSync(path.join(V2, 'meta-extra.json'), JSON.stringify(meta, null, 1))

  console.log(`thin tokens capped at their market: ${ capped }`)
  const line = ([k, v]) => console.log(`${ k.padEnd(22) } ${ usd(v.usd).padStart(16) } ${ v.wallets.size.toLocaleString().padStart(9) } wallets${ v.hidden && v.hidden < v.usd - 0.5 ? `  (${ usd(v.hidden) } not on jup.ag)` : '' }${ NOT_IN_TOTALS.has(k) ? '  (not in totals)' : '' }`)
  const sorted = Object.entries(bySource).sort((a, b) => b[1].usd - a[1].usd)
  console.log('not shown on jup.ag:')
  sorted.filter(([, v]) => v.hidden).forEach(line)
  console.log('\nshown on jup.ag:')
  sorted.filter(([, v]) => !v.hidden).forEach(line)
  console.log(`\nnew sources: ${ usd(mainUsd) } across ${ wallets.size.toLocaleString() } wallets (${ newWallets.toLocaleString() } not in the site's data), ${ usd(mainHidden) } of it not on jup.ag`)
  console.log(`site's own data: ${ usd(site.usdTotal) } across ${ site.keys.size.toLocaleString() } wallets, ${ usd(site.hiddenUsd) } of it not on jup.ag`)
  console.log(`together: ${ usd(meta.combined.canComeBackUsd) } across ${ combinedWallets.toLocaleString() } wallets, ${ usd(meta.combined.hiddenUsd) } of it not on jup.ag`)
  console.log(`index: rows in ${ Object.keys(shards).length } of the 256 files in v2/lookup-extra`)
  console.log(`nonce accounts: ${ Object.values(nonceShards).reduce((n, s) => n + Object.keys(s).length, 0).toLocaleString() } wallets, in ${ Object.keys(nonceShards).length } of the 256 files in v2/nonces`)
}

run()
