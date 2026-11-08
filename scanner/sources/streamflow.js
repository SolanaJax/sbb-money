// Streamflow vesting and payment streams: tokens that have unlocked for their recipient but were never withdrawn.
// Decoded with Streamflow's own package (@streamflow/stream), which also works out what has unlocked by now.
const { decodeStream, Contract } = require('@streamflow/stream')
const { scanProgram } = require('../lib/rpc')
const { prices, decimals, symbols } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = 'strmRqUCoQUgGUan5YhzUZa6KqdzwX5L6FpUxfmKg5m'

const scan = async (log) => {
  const now = Math.floor(Date.now() / 1000)
  const due = []
  let seen = 0
  await scanProgram(PROGRAM, [{ dataSize: 1104 }], { offset: 0, length: 1104 }, (page) => {
    for (const a of page) {
      try {
        const s = decodeStream(a.data)
        if (s.closed || Number(s.canceledAt) > 0) continue
        const raw = BigInt(new Contract(s).unlocked(now).toString()) - BigInt(s.withdrawnAmount.toString())
        if (raw > 0n) due.push({ recipient: s.recipient.toBase58(), mint: s.mint.toBase58(), raw })
      } catch (e) {
        // An account this version of the package cannot read is skipped.
      }
    }
    seen += page.length
  })
  log(`${ seen.toLocaleString() } streams, ${ due.length.toLocaleString() } with unlocked tokens not withdrawn`)
  const mints = [...new Set(due.map((d) => d.mint))]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  return due.filter((d) => isWallet(d.recipient) && dec[d.mint] != null && price[d.mint]).map((d) => {
    const amount = Number(d.raw) / 10 ** dec[d.mint]
    const value = amount * price[d.mint]
    return row(d.recipient, 'streamflow', `Unlocked on Streamflow, not withdrawn: ${ sym[d.mint] }`, sym[d.mint], amount, value, '', value, d.mint)
  })
}

module.exports = { key: 'streamflow', scan }
