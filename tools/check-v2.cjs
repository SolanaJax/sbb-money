// Searches wallets on the local v2 (node serve.cjs v2 8787) and prints what the results page shows: the banner, each
// card with its tags, and the group headings. Saves a full-page screenshot per wallet in shots/.
// Usage: node check-v2.cjs <wallet> [wallet ...]
const { chromium } = require('playwright')

const run = async () => {
  const browser = await chromium.launch({ channel: 'chrome' })
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } })
  page.on('pageerror', (e) => console.log('pageerror:', e.message))
  page.on('console', (m) => { if (m.type() === 'error' && !/404/.test(m.text())) console.log('console:', m.text()) })
  for (const wallet of process.argv.slice(2)) {
    await page.goto('http://localhost:8787/#' + wallet, { waitUntil: 'networkidle' })
    await page.waitForSelector('#result .found, #result .empty-card', { timeout: 30000 })
    await page.waitForFunction(() => !document.querySelector('.live-line.loading'), null, { timeout: 120000 }).catch(() => console.log('live checks still running after 120s'))
    await page.waitForTimeout(800)
    const shown = await page.$$eval('#result .found, #result .card.protocol, #result .group-head, #result .live-line', (nodes) => nodes.map((n) => {
      if (n.classList.contains('found')) return `BANNER ${ n.querySelector('.big .sr-only').textContent } | ${ [...n.querySelectorAll(':scope > .note')].map((x) => x.textContent).join(' | ') }`
      if (n.classList.contains('group-head')) return `--- ${ n.querySelector('h3').textContent }`
      if (n.classList.contains('live-line')) return `live: ${ n.textContent }`
      return `  ${ n.querySelector('h3').textContent } ${ n.querySelector('.protocol-amount strong').textContent } [${ [...n.querySelectorAll('.tag')].map((t) => t.textContent).join(', ') }]`
    }))
    console.log(`== ${ wallet }\n${ shown.join('\n') }`)
    await page.screenshot({ path: `${ __dirname }/shots/check-${ wallet.slice(0, 8) }.png`, fullPage: true })
  }
  const stats = await page.$$eval('#coverage .stat', (s) => s.map((x) => x.textContent.replace(/\s+/g, ' ').trim()))
  console.log('coverage:', stats.join(' || '))
  await browser.close()
}

run()
