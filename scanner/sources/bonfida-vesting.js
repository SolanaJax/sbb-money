// Bonfida's token vesting program, used for team, investor and contributor vesting in 2021-22. Tokens whose release
// time has passed stay in the vesting account until the recipient unlocks them.
const { programAccounts, accounts, pk } = require('../lib/rpc')
const { prices, decimals, symbols } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = 'CChTq6PthWU82YZkbveA3WDf7s97BWhBK4Vx9bmsT743'
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'

const scan = async (log) => {
  // Header: destination token account 0..32, mint 32..64, initialized 64; then schedules of (release time u64, amount u64).
  const now = BigInt(Math.floor(Date.now() / 1000))
  const all = await programAccounts(PROGRAM, [], { offset: 0, length: 65 + 16 * 64 })
  const due = []
  for (const a of all) {
    if (a.data.length < 65 || !a.data[64]) continue
    let raw = 0n
    for (let o = 65; o + 16 <= a.data.length; o += 16) {
      const amount = a.data.readBigUInt64LE(o + 8)
      if (amount > 0n && a.data.readBigUInt64LE(o) <= now) raw += amount
    }
    if (raw > 0n) due.push({ destination: pk(a.data, 0), mint: pk(a.data, 32), raw })
  }
  log(`${ all.length.toLocaleString() } vesting accounts, ${ due.length.toLocaleString() } with released tokens not unlocked`)
  // The destination is a token account; its owner (32..64) is the wallet. Where it is not one, it is the wallet itself.
  const dest = (await accounts(due.map((d) => d.destination))).map((a) => (a && a.owner === TOKEN && a.data.length >= 64 ? a : null))
  const mints = [...new Set(due.map((d) => d.mint))]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  const rows = []
  due.forEach((d, i) => {
    const owner = dest[i] ? pk(dest[i].data, 32) : d.destination
    if (!owner || !isWallet(owner) || dec[d.mint] == null || !price[d.mint]) return
    const amount = Number(d.raw) / 10 ** dec[d.mint]
    rows.push(row(owner, 'bonfida-vesting', `Released vesting not unlocked: ${ sym[d.mint] }`, sym[d.mint], amount, amount * price[d.mint], '', amount * price[d.mint], d.mint))
  })
  return rows
}

module.exports = { key: 'bonfida-vesting', scan }
