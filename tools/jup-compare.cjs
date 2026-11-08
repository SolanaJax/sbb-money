// For each sample wallet saved by jup-check.cjs: what Jupiter's portfolio shows (platforms with positions and their
// value), next to what the scan found for that wallet in that source, or for the site's own sources, what the site's
// data holds for it. Usage: node jup-compare.cjs [dir, default jup-check]
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const DIR = path.join(__dirname, process.argv[2] || 'jup-check')
const OUT = path.join(__dirname, '..', 'scanner', 'out')
const SITE = path.join(__dirname, '..', 'downloads', 'sbb-lookup')

const usd = (n) => '$' + Math.round(n).toLocaleString('en-US')
const scanned = {}
const siteFor = (source, wallet) => {
  const hex = crypto.createHash('sha256').update(wallet).digest('hex')
  const rows = JSON.parse(fs.readFileSync(path.join(SITE, `${ hex.slice(0, 2) }.json`), 'utf8'))[hex.slice(2, 32)] || []
  return rows.filter((r) => r[0] === source).reduce((s, r) => s + r[6], 0)
}
const scanFor = (source, wallet) => {
  if (!fs.existsSync(path.join(OUT, `${ source }.json`))) return siteFor(source, wallet)
  scanned[source] ||= JSON.parse(fs.readFileSync(path.join(OUT, `${ source }.json`), 'utf8'))
  return scanned[source].filter((r) => r.owner === wallet).reduce((s, r) => s + r.backed, 0)
}

// Jupiter's elements carry a value in USD; anything else is summed by count.
const valueOf = (el) => (typeof el.value === 'number' ? el.value : 0)

const files = fs.readdirSync(DIR).filter((f) => f !== 'platforms.json')
const bySource = {}
for (const f of files) {
  const [, source, wallet] = f.match(/^(.*)-([1-9A-HJ-NP-Za-km-z]{32,44})\.json$/) || []
  if (!source) continue
  const saved = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'))
  let shown = 'not loaded'
  if (saved.status === 200) {
    const body = JSON.parse(saved.body)
    const found = (body.fetcherResults || []).filter((r) => r.elements && r.elements.length)
    shown = found.map((r) => `${ r.id } ${ usd(r.elements.reduce((s, e) => s + valueOf(e), 0)) }`).join(', ') || 'nothing'
  } else if (saved.body && saved.body.includes('TOO_BROAD')) {
    shown = 'too many accounts to load'
  }
  ;(bySource[source] ||= []).push(`${ wallet.slice(0, 8) }  scan ${ usd(scanFor(source, wallet)) }  |  Jupiter: ${ shown }`)
}
for (const [source, lines] of Object.entries(bySource)) console.log(`== ${ source }\n  ${ lines.join('\n  ') }`)
