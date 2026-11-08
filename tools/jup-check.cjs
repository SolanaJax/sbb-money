// Opens jup.ag/portfolio for sample wallets, one at a time, and saves what the page itself loads: Jupiter's platform
// list and each wallet's positions. Used to check which sources Jupiter's portfolio already shows.
// Usage: node jup-check.cjs <wallets.json: { source: [wallet, ...] }> <out dir>
const fs = require('node:fs')
const { chromium } = require('playwright')

const [input, outDir] = process.argv.slice(2)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const run = async () => {
  const wanted = JSON.parse(fs.readFileSync(input, 'utf8'))
  fs.mkdirSync(outDir, { recursive: true })
  const browser = await chromium.launch({ channel: 'chrome' })
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  for (const [source, wallets] of Object.entries(wanted)) {
    for (const wallet of wallets) {
      const file = `${ outDir }/${ source }-${ wallet }.json`
      if (fs.existsSync(file)) continue
      let positions = null
      const onResponse = async (r) => {
        const u = r.url()
        if (u.includes('/portfolio/v2/platforms') && !fs.existsSync(`${ outDir }/platforms.json`)) fs.writeFileSync(`${ outDir }/platforms.json`, await r.text().catch(() => '[]'))
        if (u.includes(`/portfolio/v2/positions/${ wallet }`)) positions = { status: r.status(), body: await r.text().catch(() => '') }
      }
      page.on('response', onResponse)
      await page.goto(`https://jup.ag/portfolio/${ wallet }`, { waitUntil: 'networkidle', timeout: 90000 }).catch(() => {})
      for (let i = 0; i < 20 && !positions; i++) await sleep(1000)
      page.off('response', onResponse)
      fs.writeFileSync(file, JSON.stringify(positions || { status: 0, body: '' }))
      console.log(`${ source } ${ wallet.slice(0, 8) }: ${ positions ? positions.status : 'no answer' }`)
      await sleep(3000)
    }
  }
  await browser.close()
}

run()
