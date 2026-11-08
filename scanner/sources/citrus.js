// SOL in loan offers on Citrus (Famous Fox Federation's NFT loans) that no borrower ever took. Offering a loan puts
// its SOL in a lending account in the lender's and the offer's name until a borrower takes it or the lender cancels
// ("cancel offer"), which also returns the offer account's rent. Citrus is live, so only offers whose accounts had no
// transaction for a year count. Simulated cancels paid out both in full (November 2026).
const { PublicKey } = require('@solana/web3.js')
const { scanProgram, accountsMany, lastActivity, memcmp, pk } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { solPrice } = require('../lib/prices')
const { isWallet, row, tally, plural } = require('../lib/rows')

const PROGRAM = new PublicKey('JCFRaPv7852ESRwJJGRy2mysUMydXZgVVhrMLmExvmVp')
const IDLE_DAYS = 365
const WAITING_FOR_BORROWER = 0

const lendAuthorityOf = (lender, loan) => PublicKey.findProgramAddressSync([new PublicKey(lender).toBuffer(), Buffer.from('lender'), new PublicKey(loan).toBuffer()], PROGRAM)[0].toBase58()

const scan = async (log) => {
  // Loan: lender 9, status 137.
  const offers = (await scanProgram(PROGRAM.toBase58(), [memcmp(0, discriminator('Loan')), memcmp(137, [WAITING_FOR_BORROWER])], { offset: 9, length: 32 }))
    .map((a) => ({ loan: a.pubkey, rent: a.lamports, lender: pk(a.data, 0) })).filter((o) => isWallet(o.lender) && o.lender !== '11111111111111111111111111111111')
  offers.forEach((o) => { o.authority = lendAuthorityOf(o.lender, o.loan) })
  const funds = await accountsMany(offers.map((o) => o.authority), 2)
  const funded = offers.map((o, i) => ({ ...o, lamports: funds[i] ? funds[i].lamports : 0 })).filter((o) => o.lamports > 0)
  const last = await lastActivity(funded.flatMap((o) => [o.loan, o.authority]))
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  const idle = funded.filter((o) => last.get(o.loan) < cutoff && last.get(o.authority) < cutoff)
  log(`${ offers.length.toLocaleString() } open offers, ${ idle.length.toLocaleString() } idle for a year`)
  const t = tally()
  for (const o of idle) t.add(o.lender, o.lamports + o.rent)
  const sol = await solPrice()
  return t.entries().map(([owner, { n, lamports }]) => row(owner, 'citrus', `SOL in ${ plural(n, 'untaken Citrus loan offer', 'untaken Citrus loan offers') }`, 'SOL', lamports / 1e9, (lamports / 1e9) * sol))
}

module.exports = { key: 'citrus', scan }
