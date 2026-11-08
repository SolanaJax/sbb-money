// Shared by the onestep-*.cjs test scripts: loads v2/recover.js in Node, and gives an rpc through the preview server's
// relay (http://localhost:8787/api/rpc, started with `node --env-file=.env serve.cjs v2 8787` from the repo root), so no
// script here needs the RPC key. Also an rpc for a local surfpool fork (see onestep-fork.cjs).
// RECOVER=<path> loads that copy of recover.js instead of v2/recover.js.
const path = require('node:path')

const SBB = path.resolve(__dirname, '..')
const web3 = require(path.join(SBB, 'scanner/node_modules/@solana/web3.js'))
const R = require(process.env.RECOVER ? path.resolve(process.env.RECOVER) : path.join(SBB, 'v2/recover.js'))(web3)
const SITE = 'http://localhost:8787'
const rpcLocal = R.makeRpc({ relay: `${ SITE }/api/rpc`, fallback: `${ SITE }/api/rpc`, fetchFn: (...a) => fetch(...a) })
const rowsOf = (key) => require(path.join(SBB, 'scanner/out', `${ key }.json`))

// What a transaction's test run used, for a quick look at its limits.
const simInfo = async (rpc, tx) => {
  const r = (await rpc('simulateTransaction', [Buffer.from(tx.serialize()).toString('base64'), { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' }])).value
  return `units ${ r.unitsConsumed }, loaded ${ r.loadedAccountsDataSize } bytes, size ${ tx.serialize().length }, err ${ JSON.stringify(r.err) }`
}

// An rpc for a surfpool fork at `url`. The fork answers getProgramAccounts and getTokenAccountsByOwner from mainnet's
// list, so accounts it already closed or changed still show: each listed account is re-read from the fork itself (in
// base64), and only those still there are kept. It also answers a key asked twice in one getMultipleAccounts wrongly,
// so each key is asked once.
const forkRpc = (url) => {
  const base = R.makeRpc({ relay: url, fallback: url, fetchFn: (...a) => fetch(...a) })
  const reread = async (list, options) => {
    const now = []
    for (let i = 0; i < list.length; i += 50) now.push(...(await base('getMultipleAccounts', [list.slice(i, i + 50).map((a) => a.pubkey), options])).value)
    return now
  }
  const rpc = async (method, params) => {
    if (method === 'getMultipleAccounts') {
      const unique = [...new Set(params[0])]
      const got = await base(method, [unique, ...params.slice(1)])
      return { ...got, value: params[0].map((k) => got.value[unique.indexOf(k)]) }
    }
    const out = await base(method, params)
    if (method === 'getTokenAccountsByOwner') {
      const now = await reread(out.value, { encoding: 'base64', commitment: 'confirmed' })
      return { ...out, value: out.value.map((a, i) => (now[i] ? { pubkey: a.pubkey, account: now[i] } : null)).filter(Boolean) }
    }
    if (method === 'getProgramAccounts') {
      const list = Array.isArray(out) ? out : out.value
      const options = { encoding: (params[1] && params[1].encoding) || 'base64', commitment: 'confirmed', ...(params[1] && params[1].dataSlice ? { dataSlice: params[1].dataSlice } : {}) }
      const now = await reread(list, options)
      return list.map((a, i) => (now[i] && now[i].owner === params[0] ? { pubkey: a.pubkey, account: now[i] } : null)).filter(Boolean)
    }
    return out
  }
  rpc.base = base
  return rpc
}

module.exports = { SBB, SITE, web3, R, rpcLocal, rowsOf, simInfo, forkRpc }
