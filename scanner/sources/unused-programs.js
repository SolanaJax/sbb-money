// Deployed programs nobody has used for a year. Every deployed program holds rent for its full size (often several
// SOL) in its program data account, and its upgrade authority can close the program to get it back. Closing is
// permanent: the program stops working and its address can never be used again, so it only makes sense for programs
// truly abandoned. Counted: upgradeable, not redeployed for a year, no transaction for a year, at least 0.1 SOL.
// Bots now and then call thousands of programs in a day (one did on 2026-07-28), which makes every program look used,
// so a day on which a large share of these programs all had their latest transaction is ignored.
const { scanProgram, rpc, recentActivity, memcmp, pk, u64 } = require('../lib/rpc')
const { solPrice } = require('../lib/prices')
const { isWallet, row, tally, plural } = require('../lib/rows')

const LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111'
const YEAR_OF_SLOTS = 78_000_000n
const MIN_LAMPORTS = 100_000_000
const IDLE_DAYS = 365
// A day on which more than this share of the programs had their latest transaction is a mass call, not use.
const MASS_SHARE = 0.02
const dayOf = (t) => Math.floor(t / 86400)

const scan = async (log) => {
  const slot = BigInt(await rpc('getSlot'))
  // Program (state 2): its program data address at 4..36. Program data (state 3): last deploy slot 4..12, authority
  // option at 12 (1 = some), key 13..45.
  const programs = await scanProgram(LOADER, [memcmp(0, [2, 0, 0, 0]), { dataSize: 36 }], { offset: 4, length: 32 })
  const programOf = new Map(programs.map((p) => [pk(p.data, 0), p.pubkey]))
  const datas = await scanProgram(LOADER, [memcmp(0, [3, 0, 0, 0])], { offset: 0, length: 45 })
  const candidates = datas.filter((d) => d.data[12] === 1 && d.lamports >= MIN_LAMPORTS && slot - u64(d.data, 4) > YEAR_OF_SLOTS && isWallet(pk(d.data, 13)) && programOf.has(d.pubkey))
  log(`${ programs.length.toLocaleString() } programs, ${ candidates.length.toLocaleString() } upgradeable by a wallet and not redeployed for a year; checking their use`)
  const recent = await recentActivity(candidates.map((d) => programOf.get(d.pubkey)), 20)
  const perDay = new Map()
  for (const times of recent.values()) if (times.length) perDay.set(dayOf(times[0]), (perDay.get(dayOf(times[0])) || 0) + 1)
  // Programs in daily use all have their latest transaction in the last days, so those days never count as mass calls.
  const recentDays = dayOf(Date.now() / 1000) - 7
  const mass = new Set([...perDay.entries()].filter(([day, n]) => day < recentDays && n > candidates.length * MASS_SHARE).map(([day]) => day))
  log(`ignoring mass-call days: ${ [...mass].map((d) => new Date(d * 86400e3).toISOString().slice(0, 10)).join(', ') || 'none' }`)
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  const t = tally()
  for (const d of candidates) {
    const times = recent.get(programOf.get(d.pubkey))
    // Never used at all counts as idle; all 20 latest in mass calls is unknown, so it does not count.
    const real = times.length ? times.find((x) => !mass.has(dayOf(x))) : 0
    if (real !== undefined && real < cutoff) t.add(pk(d.data, 13), d.lamports)
  }
  log(`${ t.size().toLocaleString() } wallets with programs unused for a year`)
  const sol = await solPrice()
  return t.entries().map(([owner, { n, lamports }]) => row(owner, 'unused-programs',
    plural(n, 'program not used in a year', 'programs not used in a year'), 'SOL', lamports / 1e9, (lamports / 1e9) * sol))
}

module.exports = { key: 'unused-programs', scan }
