// SOL put down to make a proposal in a DAO on Realms (SPL Governance). A wallet with more open proposals than its DAO
// allows for free pays a deposit (0.1 SOL or more) into a "proposal deposit" account. Once the proposal is no longer
// being drafted or voted on, anyone can send the deposit back to the wallet that paid it ("refund_proposal_deposit"),
// but nothing does it by itself. Counted: deposits of proposals that are finished, made over a year ago (a deposit
// account has no transaction after the one that made it until it is refunded), whose payer is a wallet. Programs: the
// main SPL Governance program and the other instances listed on Realms that hold deposits.
const { programAccounts, accountsMany, rpc, pool, memcmp, pk } = require('../lib/rpc')
const { solPrice } = require('../lib/prices')
const { isWallet, row, tally, plural } = require('../lib/rows')

const PROGRAMS = ['GovER5Lthms3bLBqWub97yVrMmEogzX7xNjdXpPPCVZw', 'GqTPL6qRf5aUuqscLh8Rg2HTxPUXfhhAXDptTLhp1t2J', 'GovMaiHfpVPw8BAM1mbdzgmSZYDw2tdP32J2fapoQoYs', 'GMnke6kxYvqoAXgbFGnu84QzvNHoqqTnijWSXYYTFQbB']
// GovernanceAccountType::ProposalDeposit, 129 bytes: type 0, proposal 1..33, payer 33..65.
const DEPOSIT = 23
const SIZE = 129
// Proposal states where the deposit cannot be refunded yet: Draft, SigningOff, Voting.
const OPEN = new Set([0, 1, 2])
const IDLE_DAYS = 365

const scan = async (log) => {
  const deposits = []
  for (const program of PROGRAMS) deposits.push(...(await programAccounts(program, [memcmp(0, [DEPOSIT]), { dataSize: SIZE }], { offset: 0, length: 65 })))
  // ProposalV2: state at 65.
  const proposals = await accountsMany(deposits.map((d) => pk(d.data, 1)), 4)
  const done = deposits.filter((d, i) => proposals[i] && proposals[i].data.length > 65 && !OPEN.has(proposals[i].data[65]) && isWallet(pk(d.data, 33)))
  const last = await pool(done, 4, (d) => rpc('getSignaturesForAddress', [d.pubkey, { limit: 1 }]).then((s) => (s[0] ? s[0].blockTime || 0 : 0), () => null))
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  const t = tally()
  done.forEach((d, i) => { if (last[i] !== null && last[i] < cutoff) t.add(pk(d.data, 33), d.lamports) })
  log(`${ deposits.length.toLocaleString() } proposal deposits, ${ done.length.toLocaleString() } of finished proposals paid by a wallet, ${ t.size().toLocaleString() } wallets with deposits over a year old`)
  const sol = await solPrice()
  return t.entries().map(([owner, { n, lamports }]) => row(owner, 'realms-proposal-deposits',
    plural(n, 'Realms proposal deposit', 'Realms proposal deposits'), 'SOL', lamports / 1e9, (lamports / 1e9) * sol,
    'SOL this wallet put down to make DAO proposals on Realms. The proposals are finished, so the deposits can be sent back to it.'))
}

module.exports = { key: 'realms-proposal-deposits', scan }
