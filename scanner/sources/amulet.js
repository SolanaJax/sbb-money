// Amulet liquid staking (amtSOL): unstake tickets never claimed. Unstaking amtSOL the slow way gives a ticket for a fixed
// amount of SOL, claimable once the stake has cooled down (an epoch or two); these were never claimed, and Amulet's
// program still pays them (PosWithdrawTicketSol) to the ticket's owner, from SOL it holds aside for them.
const { scanProgram, memcmp, pk, u64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { solPrice } = require('../lib/prices')
const { isWallet, row, tally, plural } = require('../lib/rows')

const PROGRAM = 'AFX6h67CCoqcJcoFbq12dabMLDruQ38U2nogpeU7ECLa'

const scan = async (log) => {
  // TicketState: staking state 8..40, owner 40..72, SOL to claim 72..80, epoch it was made 80..88. The ticket's
  // own rent comes back too.
  const tickets = await scanProgram(PROGRAM, [memcmp(0, discriminator('TicketState'))], { offset: 0, length: 88 })
  const t = tally()
  for (const k of tickets) t.add(pk(k.data, 40), Number(u64(k.data, 72)) + k.lamports)
  log(`${ tickets.length.toLocaleString() } unclaimed tickets`)
  const sol = await solPrice()
  return t.entries().filter(([owner]) => isWallet(owner)).map(([owner, { n, lamports }]) => row(owner, 'amulet',
    plural(n, 'unclaimed Amulet unstake ticket', 'unclaimed Amulet unstake tickets'), 'SOL', lamports / 1e9, (lamports / 1e9) * sol))
}

module.exports = { key: 'amulet', scan }
