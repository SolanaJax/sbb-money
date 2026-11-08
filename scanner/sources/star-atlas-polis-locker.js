// POLIS left in Star Atlas's POLIS locker after the lock ran out. Players locked POLIS for voting power (through Star
// Atlas's proxy program, which owns each locker escrow for the player); once the lock ends, the player takes it all
// back with the proxy's "exit". Star Atlas is live, so only ended escrows with no transaction for a year count.
// Simulated exits paid back every POLIS in the escrow (November 2026). Unclaimed locking rewards are not counted.
const { scanProgram, accountsMany, lastActivity, memcmp, pk, u64, i64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices } = require('../lib/prices')
const { isWallet, row, plural } = require('../lib/rows')

const LOCKER_PROGRAM = 'Lock7kBijGCQLEFAmXcengzXKA88iDNQPriQ7TbgeyG'
const PROXY_PROGRAM = 'gateVwTnKyFrE8nxUUgfzoZTPKgJQZUbLsEidpG4Dp2'
const POLIS = 'poLisWXnNRwC6oBu1vHiuKQzFjGL4XDSu4g9qjz9qVk'
const IDLE_DAYS = 365

const scan = async (log) => {
  const now = Date.now() / 1000
  const price = (await prices([POLIS]))[POLIS]
  // Escrow: owner (the proxy) at 40, token account at 73, amount at 105, lock end at 121. POLIS has 8 decimals.
  const ended = (await scanProgram(LOCKER_PROGRAM, [memcmp(0, discriminator('Escrow'))], { offset: 0, length: 129 }))
    .map((a) => ({ escrow: a.pubkey, proxy: pk(a.data, 40), tokens: pk(a.data, 73), raw: u64(a.data, 105), end: Number(i64(a.data, 121)) }))
    .filter((e) => e.raw > 0n && e.end <= now)
  // Proxy: the player's wallet at 40. The escrow's token account may hold less than its record says.
  const [proxies, held] = await Promise.all([accountsMany(ended.map((e) => e.proxy), 4), accountsMany(ended.map((e) => e.tokens), 4)])
  const worth = []
  ended.forEach((e, i) => {
    const p = proxies[i]
    if (!p || p.owner !== PROXY_PROGRAM || !held[i] || held[i].data.length < 72) return
    const owner = pk(p.data, 40)
    const polis = Number(u64(held[i].data, 64) < e.raw ? u64(held[i].data, 64) : e.raw) / 1e8
    if (isWallet(owner) && owner !== '11111111111111111111111111111111' && polis * price >= 1) worth.push({ ...e, owner, polis })
  })
  const last = await lastActivity(worth.map((e) => e.escrow))
  const cutoff = now - IDLE_DAYS * 86400
  const byOwner = new Map()
  for (const e of worth) {
    if (last.get(e.escrow) >= cutoff) continue
    const o = byOwner.get(e.owner) || { n: 0, polis: 0 }
    o.n++
    o.polis += e.polis
    byOwner.set(e.owner, o)
  }
  log(`${ ended.length.toLocaleString() } ended escrows still holding POLIS, ${ worth.length.toLocaleString() } worth $1 or more, ${ byOwner.size.toLocaleString() } wallets idle for a year`)
  return [...byOwner.entries()].map(([owner, { n, polis }]) => row(owner, 'star-atlas-polis-locker', `POLIS in ${ plural(n, 'ended Star Atlas lock', 'ended Star Atlas locks') }`, 'POLIS', polis, polis * price,
    'The lock has run out, so you can take it all back.', polis * price, POLIS))
}

module.exports = { key: 'star-atlas-polis-locker', scan }
