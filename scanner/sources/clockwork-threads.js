// Clockwork automation threads. Clockwork switched off its network on 31 October 2023, so no thread has run since,
// but each still holds its rent plus the SOL its creator put in to pay for runs, often 1 SOL or more. The thread's
// authority can delete it ("thread_delete"), which pays all of it back. Counted: threads whose authority is a wallet,
// with no transaction for a year.
const { scanProgram, rpc, pool, memcmp, pk } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { solPrice } = require('../lib/prices')
const { isWallet, row, tally, plural } = require('../lib/rows')

const PROGRAM = 'CLoCKyJ6DXBJqqu2VWx9RLbgnwwR6BMHHuyasVmfMzBh'
const IDLE_DAYS = 365

const scan = async (log) => {
  // Thread: authority 8..40.
  const threads = (await scanProgram(PROGRAM, [memcmp(0, discriminator('Thread'))], { offset: 8, length: 32 })).filter((a) => isWallet(pk(a.data, 0)))
  const last = await pool(threads, 4, (a) => rpc('getSignaturesForAddress', [a.pubkey, { limit: 1 }]).then((s) => (s[0] ? s[0].blockTime || 0 : 0), () => null))
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  const t = tally()
  threads.forEach((a, i) => { if (last[i] !== null && last[i] < cutoff) t.add(pk(a.data, 0), a.lamports) })
  log(`${ threads.length.toLocaleString() } threads with a wallet as authority, ${ t.size().toLocaleString() } wallets with threads idle for a year`)
  const sol = await solPrice()
  return t.entries().map(([owner, { n, lamports }]) => row(owner, 'clockwork-threads',
    plural(n, 'Clockwork thread', 'Clockwork threads'), 'SOL', lamports / 1e9, (lamports / 1e9) * sol,
    'SOL held by Clockwork automation threads this wallet created. Clockwork stopped in 2023; deleting a thread pays it all back.'))
}

module.exports = { key: 'clockwork-threads', scan }
