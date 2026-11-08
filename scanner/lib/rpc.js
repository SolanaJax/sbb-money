// Solana JSON-RPC over Helius, with the key from the environment (RPC_KEY, loaded from .env by `npm run scan`).
// The key never goes into output or files.
const bs58 = require('bs58')

const URL = process.env.RPC_URL || `https://mainnet.helius-rpc.com/?api-key=${ process.env.RPC_KEY }`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const rpc = async (method, params = [], tries = 6) => {
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
      if (r.status === 429 || r.status >= 500) throw new Error(`HTTP ${ r.status }`)
      const body = await r.json()
      if (body.error) throw Object.assign(new Error(body.error.message || JSON.stringify(body.error)), { rpcError: true })
      return body.result
    } catch (e) {
      if (attempt >= tries || (e.rpcError && !/timeout|too many|busy|Rate/i.test(e.message))) throw e
      await sleep(500 * 2 ** attempt)
    }
  }
}

const b58 = (bytes) => bs58.encode(Buffer.from(bytes))
const memcmp = (offset, bytes) => ({ memcmp: { offset, bytes: typeof bytes === 'string' ? bytes : b58(bytes) } })

// All accounts of a program matching the filters: [{ pubkey, lamports, data (Buffer of the slice) }].
const programAccounts = async (program, filters = [], slice = { offset: 0, length: 0 }) => {
  const result = await rpc('getProgramAccounts', [program, { encoding: 'base64', dataSlice: slice, filters }])
  return result.map((a) => ({ pubkey: a.pubkey, lamports: a.account.lamports, data: Buffer.from(a.account.data[0], 'base64') }))
}

// The same, split into 256 calls on one byte of the data (an owner key, say), for programs too big for one answer.
const programAccountsSplit = async (program, filters, slice, splitOffset, onProgress) => {
  const all = []
  for (let b = 0; b < 256; b++) {
    all.push(...(await programAccounts(program, [...filters, memcmp(splitOffset, [b])], slice)))
    if (onProgress) onProgress(b, all.length)
  }
  return all
}

// Every matching account of a program, 10,000 a page (Helius's paged getProgramAccountsV2): fast even for programs
// with millions of accounts. Calls `onPage(pageAccounts)` as it goes, so huge scans need not sit in memory.
const scanProgram = async (program, filters = [], slice = { offset: 0, length: 0 }, onPage = null) => {
  const all = []
  let paginationKey = null
  do {
    const r = await rpc('getProgramAccountsV2', [program, { encoding: 'base64', dataSlice: slice, filters, limit: 10000, ...(paginationKey ? { paginationKey } : {}) }])
    const page = (r.accounts || []).map((a) => ({ pubkey: a.pubkey, lamports: a.account.lamports, data: Buffer.from(a.account.data[0], 'base64') }))
    if (onPage) onPage(page)
    else all.push(...page)
    paginationKey = r.paginationKey
  } while (paginationKey)
  return all
}

// Accounts by address, 100 a call: [{ lamports, owner, data (Buffer) } | null].
const accounts = async (keys) => {
  const out = []
  for (let i = 0; i < keys.length; i += 100) {
    const r = await rpc('getMultipleAccounts', [keys.slice(i, i + 100), { encoding: 'base64' }])
    out.push(...r.value.map((a) => (a ? { lamports: a.lamports, owner: a.owner, data: Buffer.from(a.data[0], 'base64') } : null)))
  }
  return out
}

// The same for very many addresses: batches of 100, `limit` calls at a time.
const accountsMany = async (keys, limit = 8) => {
  const batches = []
  for (let i = 0; i < keys.length; i += 100) batches.push(keys.slice(i, i + 100))
  return (await pool(batches, limit, (b) => accounts(b))).flat()
}

// The times (unix seconds, newest first) of each address's latest `limit` transactions, 10 lookups at a time. A lookup
// that still fails after rpc's retries throws (the source fails) rather than reading as "never used".
const recentActivity = async (addresses, limit) => {
  const times = await pool(addresses, 10, async (a) => {
    const sigs = await rpc('getSignaturesForAddress', [a, { limit }])
    return sigs.map((s) => s.blockTime || 0)
  })
  return new Map(addresses.map((a, i) => [a, times[i]]))
}

// When each address last had a transaction (unix seconds; 0 for never).
const lastActivity = async (addresses) => {
  const recent = await recentActivity(addresses, 1)
  return new Map(addresses.map((a) => [a, recent.get(a)[0] || 0]))
}

const pk = (buf, offset = 0) => bs58.encode(buf.subarray(offset, offset + 32))
const u64 = (buf, offset) => buf.readBigUInt64LE(offset)
const i64 = (buf, offset) => buf.readBigInt64LE(offset)

// Runs `fn` over items, `limit` at a time.
const pool = async (items, limit, fn) => {
  const out = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  }))
  return out
}

module.exports = { rpc, programAccounts, programAccountsSplit, scanProgram, accounts, accountsMany, recentActivity, lastActivity, memcmp, b58, pk, u64, i64, pool, sleep }
