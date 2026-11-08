// SOL in loan offers on Sharky (NFT loans) that no borrower ever took. Offering a loan puts its SOL in an escrow in
// the offer's name, and it stays there until a borrower takes it or the lender takes the offer back ("rescind loan"),
// which also returns the offer account's rent. Sharky is live, so only offers made over a year ago count (an offer
// cannot be changed once made). Simulated rescinds paid out escrow and rent in full (November 2026).
const { PublicKey } = require('@solana/web3.js')
const { scanProgram, accountsMany, memcmp, pk, i64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { solPrice, SOL } = require('../lib/prices')
const { isWallet, row, tally, plural } = require('../lib/rows')

const PROGRAM = new PublicKey('SHARKobtfF1bHhxD2eqftjHBdVSCbKo9JtgK71FhELP')
const IDLE_DAYS = 365
const OFFER = 0

const escrowOf = (loan) => PublicKey.findProgramAddressSync([Buffer.from('loan_signer'), new PublicKey(loan).toBuffer()], PROGRAM)[0].toBase58()

const scan = async (log) => {
  // Loan: value mint 49, state 82; an offer then has the lender at 83 and the offer time at 124.
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  const offers = (await scanProgram(PROGRAM.toBase58(), [memcmp(0, discriminator('Loan')), memcmp(49, SOL), memcmp(82, [OFFER])], { offset: 0, length: 132 }))
    .map((a) => ({ loan: a.pubkey, rent: a.lamports, lender: pk(a.data, 83), time: Number(i64(a.data, 124)) }))
    .filter((o) => o.time < cutoff && isWallet(o.lender) && o.lender !== '11111111111111111111111111111111')
  const escrows = await accountsMany(offers.map((o) => escrowOf(o.loan)), 4)
  const t = tally()
  offers.forEach((o, i) => { if (escrows[i] && escrows[i].lamports > 0) t.add(o.lender, escrows[i].lamports + o.rent) })
  log(`${ offers.length.toLocaleString() } SOL loan offers over a year old, from ${ t.size().toLocaleString() } wallets`)
  const sol = await solPrice()
  return t.entries().map(([owner, { n, lamports }]) => row(owner, 'sharky', `SOL in ${ plural(n, 'untaken Sharky loan offer', 'untaken Sharky loan offers') }`, 'SOL', lamports / 1e9, (lamports / 1e9) * sol))
}

module.exports = { key: 'sharky', scan }
