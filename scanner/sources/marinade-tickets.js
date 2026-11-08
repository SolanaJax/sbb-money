// Marinade "delayed unstake" tickets never claimed. Unstaking mSOL the slow way gives a ticket that can be claimed for
// SOL after an epoch or two; these were never claimed, so the SOL still waits for the ticket's owner.
const { scanProgram, memcmp, pk, u64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { solPrice } = require('../lib/prices')
const { isWallet, row, tally, plural } = require('../lib/rows')

const PROGRAM = 'MarBmsSgKXdrN1egZf5sqe1TMai9K1rChYNDJgjq7aD'

const scan = async (log) => {
  // Ticket: beneficiary 40..72, SOL to claim 72..80. The ticket's own rent comes back too.
  const tickets = await scanProgram(PROGRAM, [memcmp(0, discriminator('TicketAccountData'))], { offset: 0, length: 88 })
  const t = tally()
  for (const k of tickets) t.add(pk(k.data, 40), Number(u64(k.data, 72)) + k.lamports)
  log(`${ tickets.length.toLocaleString() } unclaimed tickets`)
  const sol = await solPrice()
  return t.entries().filter(([owner]) => isWallet(owner)).map(([owner, { n, lamports }]) => row(owner, 'marinade-tickets',
    plural(n, 'unclaimed Marinade unstake ticket', 'unclaimed Marinade unstake tickets'), 'SOL', lamports / 1e9, (lamports / 1e9) * sol))
}

module.exports = { key: 'marinade-tickets', scan }
