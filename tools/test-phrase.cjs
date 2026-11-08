// Checks the search box in v2 (against the local preview, node serve.cjs): the recovery phrase and private key guard, that
// a newer search stops an older one's live checks, and that Magic Eden escrow still shows when the token lookup fails.
const { chromium } = require('playwright')

const BASE = 'http://localhost:8787/'
// The BIP39 test phrase everyone knows; it guards nothing.
const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const NUMBERED = PHRASE.split(' ').map((w, i) => `${ i + 1 }. ${ w }`).join('\n')
const ADDRESS = 'Demo1111111111111111111111111111111111111111'

const results = []
const check = (name, ok) => results.push(`${ ok ? 'PASS' : 'FAIL' } ${ name }`)

const main = async () => {
  const browser = await chromium.launch({ channel: 'chrome' })
  const context = await browser.newContext()
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE })
  const page = await context.newPage()
  page.on('pageerror', (e) => results.push('PAGE ERROR ' + e.message))
  await page.goto(BASE, { waitUntil: 'networkidle' })
  // Firefox otherwise puts a typed phrase back in the box after a reload, in clear and with no warning.
  check('the box is not refilled after a reload', await page.getAttribute('#address', 'autocomplete') === 'off')

  const state = () => page.evaluate(() => ({
    box: document.getElementById('address').value,
    dialog: document.getElementById('phrase-pasted').open,
    warning: !document.getElementById('phrase-warning').hidden,
    masked: document.getElementById('address').classList.contains('masked'),
    hash: location.hash,
    status: document.getElementById('status').textContent
  }))
  const closeDialog = () => page.click('#phrase-ok')
  const clip = (text) => page.evaluate((t) => navigator.clipboard.writeText(t), text)

  await clip(PHRASE)
  await page.focus('#address')
  await page.keyboard.press('Meta+V')
  let s = await state()
  check('keyboard paste of a phrase stays out of the box', s.box === '' && s.dialog)
  await closeDialog()

  await clip(NUMBERED)
  await page.focus('#address')
  await page.keyboard.press('Meta+V')
  s = await state()
  check('numbered phrase is caught too', s.box === '' && s.dialog)
  await closeDialog()

  await clip(PHRASE)
  await page.click('#paste')
  await page.waitForTimeout(200)
  s = await state()
  check('Paste button with a phrase stays out of the box', s.box === '' && s.dialog)
  await closeDialog()

  await page.fill('#address', ADDRESS)
  await page.fill('#address', ADDRESS + '\n' + PHRASE)
  s = await state()
  check('whole phrase inserted at once (phone keyboard) goes back out, address kept', s.box === ADDRESS && s.dialog)
  await closeDialog()

  await page.fill('#address', '')
  await page.focus('#address')
  await page.keyboard.type('legal winner', { delay: 20 })
  s = await state()
  check('two words: no warning yet', !s.warning)
  await page.keyboard.type(' thank', { delay: 20 })
  s = await state()
  check('third word: warning shows and box blurs', s.warning && s.masked && !s.dialog)
  await page.click('#phrase-clear')

  // An address first, so Enter would search if the phrase did not stop it. Next to an address it takes six words.
  await page.fill('#address', ADDRESS + ' ')
  await page.focus('#address')
  await page.keyboard.type('legal winner thank year wave', { delay: 20 })
  s = await state()
  check('after an address, five words: no warning yet', !s.warning)
  await page.keyboard.type(' sausage', { delay: 20 })
  s = await state()
  check('after an address, the sixth word: warning shows and box blurs', s.warning && s.masked && !s.dialog)
  await page.keyboard.press('Enter')
  s = await state()
  check('Enter does not search with a phrase in the box', s.hash === '')
  await page.keyboard.type(' worth useful legal winner thank yellow', { delay: 5 })
  s = await state()
  // The box too: a popup would eat a keystroke, and the next space would close it again.
  check('typing on to a whole phrase keeps the warning, no paste popup', s.warning && !s.dialog && s.box.endsWith('legal winner thank yellow'))
  await page.click('#phrase-clear')
  s = await state()
  check('Clear the box removes it and the warning', s.box === '' && !s.warning && !s.masked)

  await clip(ADDRESS)
  await page.focus('#address')
  await page.keyboard.press('Meta+V')
  await page.waitForTimeout(500)
  s = await state()
  check('normal address paste still works', s.box === ADDRESS && !s.dialog && !s.warning && s.status === '1 address ready.')

  // 3 words from the list (access, old, exchange) among 11.
  await page.fill('#address', 'I lost access to my old wallet after the exchange closed')
  s = await state()
  check('everyday words do not trigger it', !s.warning && !s.dialog)

  // The ways people write a phrase down all count as one; lists of addresses and links to them never do.
  const w = await page.evaluate(() => window.BIP39_WORDS.slice(100, 112))
  for (const [name, text, want] of [
    ['"1-word"', w.map((x, i) => `${ i + 1 }-${ x }`).join(' '), true],
    ['"#1 word"', w.map((x, i) => `#${ i + 1 } ${ x }`).join(' '), true],
    ['"word1"', w.map((x, i) => `${ x }${ i + 1 }`).join(' '), true],
    ['quoted, with commas', w.map((x) => `"${ x }"`).join(', '), true],
    ['a JSON list', JSON.stringify(w), true],
    ['joined with hyphens', w.join('-'), true],
    ['capitalised, with a full stop', w.map((x) => x[0].toUpperCase() + x.slice(1)).join(' ') + '.', true],
    ['addresses with commas', [ADDRESS, '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin', 'srmqPvymJeFKQ4zGQed1GFppgkRHL9kaELCbyksJtPX'].join(', '), false],
    ['a long message with an address', `Hello, can you please check if there is any money left in this account from the old days? ${ ADDRESS }`, false],
    ['explorer links', [1, 2, 3].map(() => `https://solscan.io/account/${ ADDRESS }`).join('\n'), false],
  ]) check(`${ want ? 'a phrase' : 'not a phrase' }: ${ name }`, await page.evaluate((t) => isFullPhrase(t), text) === want)

  // Labels next to addresses are often words from the list.
  const labelled = ['Main', 'Old', 'Work', 'Family', 'Test', 'Spare'].map((l) => `${ l } account: ${ ADDRESS }`).join('\n')
  check('not a phrase: labelled addresses', !(await page.evaluate((t) => isFullPhrase(t) || isPhraseStart(t), labelled)))
  // Everyday words from the list in a note next to an address.
  for (const note of [`Can you check this one? ${ ADDRESS }`, `${ ADDRESS } is this one empty?`, `Old main account: ${ ADDRESS }`, `Please help, my account: ${ ADDRESS }`]) {
    check(`not a phrase: "${ note.replace(ADDRESS, '<address>') }"`, !(await page.evaluate((t) => isFullPhrase(t) || isPhraseStart(t), note)))
  }
  // A long note before a phrase, with fewer than 60% of all its words from the list.
  const longNote = `Hello, I think my wallet has money stuck somewhere, can you please check it for me? My words are ${ w.join(' ') }`
  check('a phrase after a long note warns', await page.evaluate((t) => isPhraseStart(t), longNote))
  // One word mistyped, after a short note next to an address: 11 of 14 words from the list.
  const typo = `${ ADDRESS }\nmy words: ${ [...w.slice(0, 5), 'xqzt', ...w.slice(6)].join(' ') }`
  check('a phrase with one word mistyped, next to an address, warns', await page.evaluate((t) => isPhraseStart(t), typo))

  // A private key, the three ways wallets show one.
  const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
  const hashBefore = (await state()).hash
  for (const [name, key] of [
    ['base58', Array.from({ length: 88 }, (_, i) => B58[(i * 7) % 58]).join('')],
    ['a list of numbers', JSON.stringify(Array.from({ length: 64 }, (_, i) => (i * 37) % 256))],
    ['hex', 'ab'.repeat(64)],
    ['base58, quoted and labelled', `key: "${ Array.from({ length: 88 }, (_, i) => B58[(i * 7) % 58]).join('') }"`],
  ]) {
    await page.fill('#address', key)
    await page.keyboard.press('Enter')
    s = await state()
    const title = await page.textContent('#phrase-title')
    check(`a private key as ${ name }: warning, blurred, no search`, s.warning && s.masked && s.hash === hashBefore && title.includes('private key'))
  }
  // A transaction's link holds its signature, 88 characters like a key.
  for (const link of ['https://solscan.io/tx/', 'solscan.io/tx/']) {
    await page.fill('#address', `${ ADDRESS }\n${ link }${ Array.from({ length: 88 }, (_, i) => B58[(i * 7) % 58]).join('') }`)
    s = await state()
    check(`an address with a transaction link (${ link }…): no warning`, !s.warning && !s.masked)
  }
  await page.fill('#address', '')

  // The live checks of an older search's wallets not read yet are skipped once a newer search starts.
  const owners = []
  const read = new Set()
  await page.route('**/api/rpc', async (route) => {
    const body = JSON.parse(route.request().postData())
    if (body.method === 'getTokenAccountsByOwner') owners.push(body.params[0])
    if (body.method === 'getMultipleAccounts') body.params[0].forEach((k) => read.add(k))
    await new Promise((r) => setTimeout(r, 100))
    // Calls still waiting when the test moves on are dropped with the route.
    await route.fulfill({ json: { jsonrpc: '2.0', id: 1, result: body.method === 'getMultipleAccounts' ? { value: body.params[0].map(() => null) } : { value: [] } } }).catch(() => {})
  })
  const older = [ADDRESS, '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin', 'srmqPvymJeFKQ4zGQed1GFppgkRHL9kaELCbyksJtPX']
  await page.fill('#address', older.join('\n'))
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => document.getElementById('results-title').textContent.startsWith('Results for'))
  const newer = 'So11111111111111111111111111111111111111112'
  await page.fill('#address', newer)
  await page.keyboard.press('Enter')
  await page.waitForTimeout(4000)
  // Each wallet's deposit with the first marketplace, read by the offer deposit check.
  const escrow = await page.evaluate(async (list) => {
    const [R, { houses }] = await Promise.all([loadRecover(), loadHouses()])
    return list.map((o) => R.ahEscrow(houses[0], o)[0].toBase58())
  }, [older[1], older[2], newer])
  check("a newer search skips the older one's wallets not read yet", owners.includes(newer) && !owners.includes(older[1]) && !owners.includes(older[2]))
  check("a newer search skips the older one's offer deposits not read yet", read.has(escrow[2]) && !read.has(escrow[0]) && !read.has(escrow[1]))
  await page.unroute('**/api/rpc')

  // The relay refuses the token lookup (the public node does too); the Magic Eden escrow read still runs and shows.
  await page.route('**/api/rpc', async (route) => {
    const body = JSON.parse(route.request().postData())
    if (body.method === 'getTokenAccountsByOwner') return route.fulfill({ status: 400, json: { error: 'method not allowed' } }).catch(() => {})
    const result = body.method === 'getAccountInfo' ? { value: { lamports: 5000000000 } } : body.method === 'getMultipleAccounts' ? { value: body.params[0].map(() => null) } : { value: [] }
    await route.fulfill({ json: { jsonrpc: '2.0', id: 1, result } }).catch(() => {})
  })
  await page.fill('#address', ADDRESS)
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => !document.querySelector('.live-line.loading') && document.getElementById('results-title').textContent === 'Results', null, { timeout: 15000 }).catch(() => {})
  const text = await page.textContent('#result')
  check('token lookup refused: Magic Eden escrow still shows, with the token check failed', text.includes('5 SOL') && text.includes('Could not check token accounts and NFTs just now'))
  await page.unroute('**/api/rpc')

  await page.screenshot({ path: __dirname + '/shots/phrase-check-end.png' })
  await browser.close()
  console.log(results.join('\n'))
  if (results.some((r) => !r.startsWith('PASS'))) process.exitCode = 1
}

main()
