// Tokens staked in Quarry farms run by projects other than Saber (Saber's are covered with Saber), mostly Marinade's
// 2021-22 mSOL and mSOL-SOL LP farms. "Withdraw tokens" gives the stake back from the miner's own vault. Farms still
// paying rewards are live, so they are left out; rewards themselves are not counted (none of their tokens has a
// price). Marinade's LP is counted as the SOL and mSOL its pool pays out for it.
const bs58 = require('bs58')
const { scanProgram, programAccounts, accounts, accountsMany, memcmp, pk, u64, pool } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { prices, decimals, symbols, SOL } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = 'QMNeHCGYnLVDn1icRAfQZpjPLBNkfGbSKRB83G5d8KB'
const SABER_REWARDER = 'rXhAofQCT7NN9TUqigyEAUzV1uLL4boeD8CRkNBSkYk'
// Rewarders by who runs them, where their reward token says so (The Vault's pay its vPTS points).
const NAMES = {
  J829VB5Fi7DMoMLK7bsVGFM82cRU61BKtiPz9PNFdL7b: 'Marinade',
  '9aE2s74qwiyWkRyRtfxKYLTX6XFLdoaTx8UEr6DE8SEd': 'The Vault',
  '3S8DzRzT44GcSrNa6ywWgnh68REgQ4gvMNDBrqcudzVj': 'The Vault',
  DBQ3FGLzHrbkfD8MpgXd5aGx9Bwqkt4gGhkYCoDuzz9W: 'The Vault'
}
const MSOL = 'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So'
const MARINADE_LP = 'LPmSozJJ8Jh69ut2WP3XmVohTjL4ipR18yiCzxrUmVj'
const MARINADE_STATE = '8szGkuLTAux9XMgZ2vtY39jVSowEcpBfFfD8hXSEqdGC'
const SOL_LEG = 'UefNb6z6yvArqe4cJHTXCqStRsKmWhGxnZzuHbikP5Q'
const MSOL_LEG = '7GgPYjS5Dza89wV6FpZ23kUJRG5vbQ1GM25ezspYFSoE'

// What Marinade's "remove liquidity" pays per LP: the SOL leg less the state's rent_exempt_for_token_acc (138), and
// the mSOL leg, over the state's liq_pool.lp_supply. The pool sits after variable-size parts of the state, so it is
// found by its LP mint; lp_supply follows 87 bytes later (Marinade IDL, LiqPool).
const marinadeLp = async () => {
  const [state, solLeg, msolLeg] = await accounts([MARINADE_STATE, SOL_LEG, MSOL_LEG])
  const lpAt = state.data.indexOf(Buffer.from(bs58.decode(MARINADE_LP)))
  return { sol: BigInt(solLeg.lamports) - u64(state.data, 138), msol: u64(msolLeg.data, 64), supply: u64(state.data, lpAt + 87) }
}

const scan = async (log) => {
  // Rewarder: annual rewards rate 107. Quarry: rewarder 8, mint 40, decimals 75, rewards share 116, deposited 124.
  const rewarders = new Map((await scanProgram(PROGRAM, [memcmp(0, discriminator('Rewarder'))], { offset: 107, length: 8 })).map((r) => [r.pubkey, u64(r.data, 0)]))
  const quarries = (await scanProgram(PROGRAM, [memcmp(0, discriminator('Quarry'))], { offset: 0, length: 132 })).map((q) => ({
    key: q.pubkey,
    rewarder: pk(q.data, 8),
    mint: pk(q.data, 40),
    live: (rewarders.get(pk(q.data, 8)) || 0n) > 0n && u64(q.data, 116) > 0n,
    deposited: u64(q.data, 124)
  })).filter((q) => q.rewarder !== SABER_REWARDER && q.deposited > 0n)
  const mints = [...new Set([...quarries.map((q) => q.mint), MSOL, SOL])]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])
  const counted = quarries.filter((q) => !q.live && (price[q.mint] || q.mint === MARINADE_LP))
  log(`${ quarries.length } quarries with deposits outside Saber's, ${ quarries.filter((q) => q.live).length } still paying out, ${ counted.length } with a price`)

  // Miner: authority 40, token vault 73, balance 129.
  const miners = []
  await pool(counted, 3, async (q) => {
    const got = await programAccounts(PROGRAM, [memcmp(0, discriminator('Miner')), memcmp(8, q.key)], { offset: 40, length: 97 })
    for (const m of got) {
      const balance = u64(m.data, 89)
      if (balance > 0n && isWallet(pk(m.data, 0))) miners.push({ owner: pk(m.data, 0), vault: pk(m.data, 33), balance, q })
    }
  })
  // The stake sits in each miner's own vault: count no more than that holds.
  const vaults = await accountsMany(miners.map((m) => m.vault), 4)
  const lp = await marinadeLp()
  log(`${ miners.length.toLocaleString() } wallet miners`)

  const rows = []
  const tokenRow = (owner, position, mint, raw) => {
    if (raw <= 0n) return
    const amount = Number(raw) / 10 ** dec[mint]
    const value = amount * (price[mint] || 0)
    rows.push(row(owner, 'quarry-other', position, mint === SOL ? 'SOL' : sym[mint], amount, value, '', value, mint === SOL ? null : mint))
  }
  miners.forEach((m, i) => {
    const held = vaults[i] ? u64(vaults[i].data, 64) : 0n
    const raw = held < m.balance ? held : m.balance
    const farm = `${ NAMES[m.q.rewarder] || 'Quarry' } farm`
    if (m.q.mint !== MARINADE_LP) return tokenRow(m.owner, `${ farm }: ${ sym[m.q.mint] }`, m.q.mint, raw)
    tokenRow(m.owner, `${ farm }: Marinade mSOL-SOL LP, SOL`, SOL, raw * lp.sol / lp.supply)
    tokenRow(m.owner, `${ farm }: Marinade mSOL-SOL LP, mSOL`, MSOL, raw * lp.msol / lp.supply)
  })
  return rows
}

module.exports = { key: 'quarry-other', scan }
