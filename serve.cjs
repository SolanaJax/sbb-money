// Local preview: serves a folder (v2 by default) and fetches anything it does not have (meta.json, the lookup,
// friends and recover shards, auction-houses.json) from the live site, so searches use live data.
// Usage: node serve.cjs [folder] [port].
// With RPC_KEY set (node --env-file=.env serve.cjs), /api/rpc forwards to Helius, standing in for the live site's
// own relay to its private node; the key stays here and never reaches the browser. Without it, /api/rpc answers 404
// and the page falls back to the public node, as it does whenever the relay cannot answer.
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, process.argv[2] || 'v2')
const PORT = Number(process.argv[3] || 8787)
const LIVE = 'https://sbb.money'
const RELAY = process.env.RPC_KEY ? `https://mainnet.helius-rpc.com/?api-key=${ process.env.RPC_KEY }` : null

const readBody = (req) => new Promise((ok) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c)).on('end', () => ok(Buffer.concat(chunks)))
})

// Same policy as the live site, so anything v2 does that it would block shows up here too.
const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' https://solana-rpc.publicnode.com; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.css': 'text/css'
}

const localFile = (root, urlPath) => {
  const clean = urlPath === '/' ? '/index.html' : ['/faq', '/sources', '/game'].includes(urlPath) ? `${ urlPath }.html` : urlPath
  const file = path.join(root, clean)
  if (!file.startsWith(root + path.sep)) return null
  return fs.existsSync(file) && fs.statSync(file).isFile() ? file : null
}

// The preview page itself, or a script with no Origin; any other web page open in the browser could spend the key.
const OWN_ORIGINS = new Set([`http://localhost:${ PORT }`, `http://127.0.0.1:${ PORT }`])

const server = http.createServer(async (req, res) => {
  const url = URL.parse(req.url, 'http://x')
  if (!url) {
    res.writeHead(400).end()
    return
  }
  const urlPath = url.pathname
  if (req.method === 'POST' && urlPath === '/api/rpc' && RELAY && (!req.headers.origin || OWN_ORIGINS.has(req.headers.origin))) {
    // A connection Helius drops halfway through a reply is a 502, not a crash.
    const r = await fetch(RELAY, { method: 'POST', headers: { 'content-type': 'application/json' }, body: await readBody(req) })
      .then(async (up) => ({ status: up.status, body: Buffer.from(await up.arrayBuffer()) }))
      .catch(() => null)
    res.writeHead(r ? r.status : 502, { 'content-type': 'application/json' })
    res.end(r ? r.body : '')
    return
  }
  if (req.method !== 'GET') {
    res.writeHead(404).end()
    return
  }
  const file = localFile(ROOT, urlPath)
  if (file) {
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'content-security-policy': CSP, 'cache-control': 'no-store' })
    fs.createReadStream(file).pipe(res)
    return
  }
  try {
    const live = await fetch(LIVE + urlPath)
    const body = Buffer.from(await live.arrayBuffer())
    res.writeHead(live.status, { 'content-type': live.headers.get('content-type') || 'application/octet-stream' })
    res.end(body)
  } catch (e) {
    res.writeHead(502).end('could not reach ' + LIVE)
  }
})

// Only this machine: /api/rpc spends the RPC key for whoever reaches it.
server.listen(PORT, '127.0.0.1', () => console.log(`Serving ${ path.relative(__dirname, ROOT) } at http://localhost:${ PORT }${ RELAY ? ', /api/rpc relayed to Helius' : '' }`))
