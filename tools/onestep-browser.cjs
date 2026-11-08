// Checks the one-step buttons in a real browser, the way a visitor uses them, with a fake wallet that connects as the
// searched address and refuses to sign. Nothing is ever signed or sent.
// Needs the preview server running (from the repo root: node --env-file=.env serve.cjs v2 8787).
// Usage, from sbb-money/tools/:
//   node onestep-browser.cjs plan "<card title>" <wallet...>   the card's rows, the plan its button shows, and an approve
//                                                               attempt the fake wallet refuses
//   node onestep-browser.cjs cards <wallet...>                  which result cards show the button
//   node onestep-browser.cjs regress                            the existing buttons on 3A5AuwDW… still show, and Almond plans
// OVERRIDE=<dir> serves that folder's recover.js, shared.js and app.js (those present) in place of v2's.
// FORK=<url> sends the page's /api/rpc to a surfpool fork (see onestep-fork.cjs); WATCH=<seconds> then keeps printing
// the panel as it changes, for following a plan across steps sent to the fork.
const fs = require('node:fs')
const path = require('node:path')
const { chromium } = require('playwright')
const { SITE, forkRpc } = require('./onestep-lib.cjs')

const REGRESS_WALLET = '3A5AuwDWP4fT7RUqNBj51AxdS4uYkjEZmFYrykBJPp1X'
const REGRESS_CARDS = ['Friktion', 'Hubble', 'PsyFi and PsyOptions', 'Katana', 'Almond', 'Serum trading account deposits', 'Serum']
const OVERRIDE = process.env.OVERRIDE
const WATCH = Number(process.env.WATCH || 0)
const rpc = process.env.FORK ? forkRpc(process.env.FORK) : null

const fakeWallet = (address) => `
  (() => {
    const wallet = {
      version: '1.0.0', name: 'Test Wallet', icon: 'data:image/svg+xml;base64,PHN2Zy8+', chains: ['solana:mainnet'], accounts: [],
      features: {
        'standard:connect': { version: '1.0.0', connect: async () => ({ accounts: [{ address: '${ address }', publicKey: new Uint8Array(32), chains: ['solana:mainnet'], features: [] }] }) },
        'solana:signTransaction': { version: '1.0.0', supportedTransactionVersions: [0], signTransaction: async () => { window.__signAttempts = (window.__signAttempts || 0) + 1; throw new Error('test wallet never signs') } },
      },
    }
    window.addEventListener('wallet-standard:app-ready', (e) => e.detail.register(wallet))
    window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: (api) => api.register(wallet) }))
  })()`

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const lines = (text) => text.split('\n').filter(Boolean)

const routeOverrides = async (page) => {
  for (const name of ['recover.js', 'shared.js', 'app.js']) {
    const file = path.join(OVERRIDE, name)
    if (fs.existsSync(file)) await page.route(new RegExp(`/${ escape(name) }(\\?|$)`), (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: fs.readFileSync(file) }))
  }
}

const routeFork = (page) => page.route('**/api/rpc', async (route) => {
  const body = JSON.parse(route.request().postData())
  const reply = (fields) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ jsonrpc: '2.0', id: body.id, ...fields }) })
  try {
    await reply({ result: await rpc(body.method, body.params) })
  } catch (e) {
    await reply({ error: { code: -32000, message: e.message } })
  }
})

// Opens the site in a new page with the fake wallet, searches `address` and returns the page and its result cards.
const search = async (browser, address) => {
  const page = await browser.newPage()
  page.on('pageerror', (e) => console.log('  PAGE ERROR', e.message))
  if (OVERRIDE) await routeOverrides(page)
  if (rpc) await routeFork(page)
  await page.addInitScript(fakeWallet(address))
  await page.goto(`${ SITE }/`, { waitUntil: 'networkidle' })
  await page.fill('#address', address)
  await page.click('#go')
  await page.waitForSelector('#result article.card.protocol', { timeout: 60000 })
  await page.waitForTimeout(1500)
  const cards = await page.$$eval('#result article.card.protocol', (cs) => cs.map((c) => ({
    title: c.querySelector('h3').textContent,
    button: !!c.querySelector('.recover button'),
    rows: [...c.querySelectorAll('tbody tr')].map((tr) => tr.innerText.replace(/\s+/g, ' '))
  })))
  return { page, cards }
}

const listCards = async (browser, address) => {
  const { page, cards } = await search(browser, address)
  console.log(`== ${ address }`)
  for (const c of cards) console.log(`  card: ${ c.title }${ c.button ? ' [button]' : '' }`)
  await page.close()
  return cards
}

// Presses one card's button, connects the fake wallet and returns the panel text once the plan (or an error) shows.
const planCard = async (browser, title, address) => {
  const { page, cards } = await search(browser, address)
  console.log(`== ${ address }`)
  const info = cards.find((c) => c.title === title)
  if (!info) {
    console.log(`  no card ${ title } (cards: ${ cards.map((c) => c.title).join(', ') })`)
    await page.close()
    return ''
  }
  for (const r of info.rows) console.log(`  row: ${ r }`)
  if (!info.button) {
    console.log('  no button on the card')
    await page.close()
    return ''
  }
  const card = page.locator('#result article.card.protocol', { has: page.locator('h3', { hasText: new RegExp(`^${ escape(title) }$`) }) }).first()
  await card.evaluate((c) => c.setAttribute('data-test', 'card'))
  const panelText = async () => lines(await card.locator('.recover-panel').innerText()).join('\n    ')
  const settled = () => page.waitForFunction(() => {
    const p = document.querySelector('[data-test=card] .recover-panel')
    return p && p.children.length && !p.querySelector('p.muted')
  }, null, { timeout: 180000 })
  console.log(`  above button: ${ await card.locator('.recover > p').first().innerText() }`)
  await card.locator('.recover button', { hasText: 'Get it back with my wallet' }).click()
  await card.locator('.recover-panel button', { hasText: 'Connect Test Wallet' }).click({ timeout: 30000 })
  if (WATCH) {
    let last = ''
    const end = Date.now() + WATCH * 1000
    while (Date.now() < end) {
      const text = await panelText()
      if (text !== last) console.log(`  [${ new Date().toISOString().slice(11, 19) }] panel:\n    ${ text }`)
      last = text
      await page.waitForTimeout(2000)
    }
    await page.close()
    return last
  }
  await settled()
  const text = await panelText()
  console.log(`  panel:\n    ${ text }`)
  const approve = card.locator('.recover-panel button', { hasText: /^Approve/ })
  if (await approve.count()) {
    await approve.click()
    await settled()
    const after = lines(await card.locator('.recover-panel').innerText()).slice(0, 2).join(' | ')
    console.log(`  after approve (the test wallet refuses): ${ after } | sign attempts ${ await page.evaluate(() => window.__signAttempts || 0) }`)
  }
  await page.close()
  return text
}

const regress = async (browser) => {
  const cards = await listCards(browser, REGRESS_WALLET)
  const missing = REGRESS_CARDS.filter((t) => !cards.some((c) => c.title === t && c.button))
  console.log(missing.length ? `MISSING BUTTONS: ${ missing.join(', ') }` : `all ${ REGRESS_CARDS.length } existing buttons show`)
  const text = await planCard(browser, 'Almond', REGRESS_WALLET)
  const planned = /^This will:/m.test(text.replace(/\n {4}/g, '\n'))
  console.log(planned ? 'Almond plans a step (recover.js loads)' : 'ALMOND DID NOT PLAN')
  if (missing.length || !planned) process.exitCode = 1
}

;(async () => {
  const [mode, ...rest] = process.argv.slice(2)
  if (!['plan', 'cards', 'regress'].includes(mode) || (mode === 'plan' && rest.length < 2) || (mode === 'cards' && !rest.length)) {
    console.log('Usage: node onestep-browser.cjs plan "<card title>" <wallet...> | cards <wallet...> | regress')
    process.exit(1)
  }
  const browser = await chromium.launch({ channel: 'chrome' })
  try {
    if (mode === 'regress') await regress(browser)
    if (mode === 'cards') for (const address of rest) await listCards(browser, address)
    if (mode === 'plan') for (const address of rest.slice(1)) await planCard(browser, rest[0], address)
  } finally {
    await browser.close()
  }
})()
