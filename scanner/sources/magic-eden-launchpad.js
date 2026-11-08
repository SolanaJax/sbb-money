// Rent in Magic Eden Launchpad mints (its own candy machine program). Each launch has an order account of about 1.4
// SOL that its creator paid for, holding the random order of the items to mint. Its candy machine's authority gets
// that rent back with "withdraw order rent" once the mint is finished; for a mint that never sold out, the authority
// first ends it by setting the items available to the number minted ("update candy machine"). Magic Eden is live, so
// only launches whose candy machine had no transaction for a year count. Simulated end-and-withdraw paid out the
// rent in full (November 2026). Left out: machines the program can no longer read, so their rent cannot come back. A
// test run of "withdraw order rent" on each of the 1,238 machines (7 Nov 2026) failed with AccountDidNotDeserialize on
// 104 of them, exactly those `readable` refuses: 101 made by an older version of the program (an extra 0 byte before
// their uuid), one even older, and 2 with an option tag that is not 0 or 1.
const { scanProgram, accountsMany, lastActivity, memcmp, pk } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { solPrice } = require('../lib/prices')
const { isWallet, row, tally, plural } = require('../lib/rows')

const PROGRAM = 'CMZYPASGWeTz7RNGHaRJfCq2XQ5pYK6nDvVQxzkH51zb'
const IDLE_DAYS = 365

// Candy machine (Borsh): the uuid's length (6) as a u32 at 128, the notary's option tag at 155, then the notary (if
// set) and the order account, then the tags the program reads after them: lite (a bool), the notary flags (a vector of
// bools), the MIP-1 rule set (an option) and open edition (an option of a bool). Each tag must be 0 or 1.
const flag = (b) => b === 0 || b === 1
const readable = (m) => {
  if (!m || m.owner !== PROGRAM || m.data.length < 300) return false
  const d = m.data
  if (d.readUInt32LE(128) !== 6 || !flag(d[155])) return false
  let o = 156 + (d[155] ? 32 : 0) + 32
  if (!flag(d[o])) return false
  const n = d.readUInt32LE(o + 1)
  o += 5
  if (n > 20 || !d.subarray(o, o + n).every(flag)) return false
  o += n
  if (!flag(d[o])) return false
  o += d[o] ? 33 : 1
  return flag(d[o]) && (!d[o] || flag(d[o + 1]))
}

const scan = async (log) => {
  // Order: candy machine at 12. Candy machine: authority at 8.
  const orders = (await scanProgram(PROGRAM, [memcmp(0, discriminator('Order'))], { offset: 12, length: 32 })).map((a) => ({ lamports: a.lamports, machine: pk(a.data, 0) }))
  const machineKeys = [...new Set(orders.map((o) => o.machine))]
  const [machines, last] = await Promise.all([accountsMany(machineKeys, 2), lastActivity(machineKeys)])
  const authority = new Map(machineKeys.map((k, i) => [k, readable(machines[i]) ? pk(machines[i].data, 8) : null]))
  const unreadable = machines.filter((m) => m && m.owner === PROGRAM && !readable(m)).length
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  const t = tally()
  for (const o of orders) {
    const owner = authority.get(o.machine)
    if (owner && isWallet(owner) && owner !== '11111111111111111111111111111111' && last.get(o.machine) < cutoff) t.add(owner, o.lamports)
  }
  log(`${ orders.length.toLocaleString() } launch order accounts, ${ unreadable.toLocaleString() } machines the program can no longer read left out, idle ones from ${ t.size().toLocaleString() } creators`)
  const sol = await solPrice()
  return t.entries().map(([owner, { n, lamports }]) => row(owner, 'magic-eden-launchpad', `Rent in ${ plural(n, 'Magic Eden Launchpad mint', 'Magic Eden Launchpad mints') }`, 'SOL', lamports / 1e9, (lamports / 1e9) * sol,
    'Getting it back ends the mint for good.'))
}

module.exports = { key: 'magic-eden-launchpad', scan }
