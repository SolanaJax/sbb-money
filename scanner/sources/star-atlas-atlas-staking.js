// ATLAS staked in Star Atlas's ATLAS staking (ATLAS locker), and the POLIS rewards it has earned. The owner unstakes
// ("unstake tokens", which also pays out the POLIS), waits the cooldown (21 days), then withdraws the ATLAS; ATLAS
// already unstaked and past its cooldown can be withdrawn now. Star Atlas is live, but its crank touches every staking
// account each period, so "idle" here means no stake, harvest or unstake by the owner for a year (from the account's
// own timestamps). Simulated unstakes paid the recorded POLIS rewards (a little more, from the last period), and
// simulated withdrawals every ATLAS (November 2026). POLIS rewards are capped at what the reward vault holds.
const { PublicKey } = require('@solana/web3.js')
const { scanProgram, accounts, accountsMany, memcmp, pk, u64, i64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = 'ATLocKpzDbTokxgvnLew3d7drZkEzLzDpzwgrgWKDbmc'
const REGISTERED_STAKE = 'J5GhV1WKcEU98c1kZt36ixjaErrrPNWbZhg3JQDg114E'
const ATLAS = 'ATLASXmbPQxBUYbxPsV97usA3fPQYEqzQBUHgiFCUsXx'
const POLIS = 'poLisWXnNRwC6oBu1vHiuKQzFjGL4XDSu4g9qjz9qVk'
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
const IDLE_DAYS = 365

const ata = (owner, mint) => PublicKey.findProgramAddressSync([new PublicKey(owner).toBuffer(), new PublicKey(TOKEN).toBuffer(), new PublicKey(mint).toBuffer()], new PublicKey(ATA_PROGRAM))[0].toBase58()
const balance = (a) => (a && a.data.length >= 72 ? u64(a.data, 64) : 0n)

const scan = async (log) => {
  const now = Date.now() / 1000
  const cutoff = now - IDLE_DAYS * 86400
  // RegisteredStake: cooldown (seconds) at 114.
  const [registered, vault] = await accounts([REGISTERED_STAKE, ata(REGISTERED_STAKE, POLIS)])
  const cooldown = Number(u64(registered.data, 114))
  // StakingAccount: owner 8, registered stake 40, total stake 104, pending rewards 120, staked at 138, last harvest 154,
  // unstaked at 162. Both tokens have 8 decimals.
  const idle = (await scanProgram(PROGRAM, [memcmp(0, discriminator('StakingAccount')), memcmp(40, REGISTERED_STAKE)], { offset: 0, length: 170 }))
    .map((a) => ({ account: a.pubkey, owner: pk(a.data, 8), raw: u64(a.data, 104), pending: Number(u64(a.data, 120)), unstaked: Number(i64(a.data, 162)), last: Math.max(...[138, 154, 162].map((o) => Number(i64(a.data, o)))) }))
    .filter((s) => s.raw > 0n && s.last < cutoff && isWallet(s.owner) && s.owner !== '11111111111111111111111111111111')
  const escrows = await accountsMany(idle.map((s) => ata(s.account, ATLAS)), 4)
  const pendingTotal = idle.reduce((sum, s) => sum + s.pending, 0)
  const rewardShare = Math.min(1, Number(balance(vault)) / (pendingTotal || 1))
  const price = await prices([ATLAS, POLIS])
  log(`${ idle.length.toLocaleString() } staking accounts untouched by their owner for a year; reward vault covers ${ Math.round(rewardShare * 100) }% of their POLIS`)
  return idle.flatMap((s, i) => {
    const atlas = Number(balance(escrows[i]) < s.raw ? balance(escrows[i]) : s.raw) / 1e8
    const polis = (s.pending * rewardShare) / 1e8
    const ready = s.unstaked > 0 && s.unstaked + cooldown <= now
    return [
      row(s.owner, 'star-atlas-atlas-staking', 'ATLAS staked in Star Atlas', 'ATLAS', atlas, atlas * price[ATLAS],
        ready ? 'Already unstaked and past its wait: withdraw it now.' : `Unstake it, wait ${ Math.round(cooldown / 86400) } days, then withdraw.`, atlas * price[ATLAS], ATLAS),
      row(s.owner, 'star-atlas-atlas-staking', 'POLIS earned by staked ATLAS', 'POLIS', polis, polis * price[POLIS], 'Paid out when you harvest or unstake.', polis * price[POLIS], POLIS)
    ]
  })
}

module.exports = { key: 'star-atlas-atlas-staking', scan }
