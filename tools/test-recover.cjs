// Checks the two parts of v2/recover.js that decide where money goes and which node answers, with no network:
// - the safety check (checkInstructions): for each of its branches, a real instruction from recover.js's own builder
//   passes, and the same with someone else as the recipient, the signer or the account, unsigned, or not read on chain as
//   the owner's, is refused;
// - makeRpc: which calls go to the relay, which fall back to the public node, and which never do.
// Run it after any change to checkInstructions, a builder or makeRpc; a new button adds its own case to CASES.
// Usage, from tools/: node test-recover.cjs (RECOVER=<file> tests another copy of recover.js). Exits 1 on any FAIL.
const fs = require('fs')
const crypto = require('crypto')
const { R, web3 } = require('./onestep-lib.cjs')

const { PublicKey, TransactionInstruction, Keypair, VersionedTransaction, TransactionMessage } = web3
const key = () => Keypair.generate().publicKey
const owner = key()
const other = key()
const acct = key()
const mint = key()
const mint2 = key()
const mint3 = key()
const WSOL = new PublicKey('So11111111111111111111111111111111111111112')
const SOL_HOUSE = '6HuS897u72U6y87VLfNkks6pRBMgtzuTHx6vpLhNmqVH'
const t22Ata = (o, m = mint) => PublicKey.findProgramAddressSync([o.toBuffer(), new PublicKey(R.PROGRAM.token2022).toBuffer(), m.toBuffer()], new PublicKey(R.PROGRAM.ata))[0]
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b }
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b }

let failed = 0
const check = (name, pass, detail = '') => {
  console.log(`${ pass ? 'PASS' : 'FAIL' } ${ name }${ detail ? `: ${ detail }` : '' }`)
  if (!pass) failed++
}

// A copy of `ix` changed by `f(keys, data)`, which edits them in place or returns { keys, data }.
const edit = (ix, f) => {
  const keys = ix.keys.map((k) => ({ ...k }))
  const data = Buffer.from(ix.data)
  const out = f(keys, data) || {}
  return new TransactionInstruction({ programId: ix.programId, keys: out.keys || keys, data: out.data || data })
}
const to = (n, pubkey = other) => (keys) => { keys[n].pubkey = pubkey }
const unsigned = (n) => (keys) => { keys[n].isSigner = false }

// The error if the safety check refuses `ixs`, else null. Any other error is a bug in the case itself.
const refusal = (ixs, { mints = [], own = [], fees = [] } = {}) => {
  try {
    R.checkInstructions(ixs, owner, mints, own, fees)
    return null
  } catch (e) {
    if (!e.message.startsWith('Safety check failed')) throw e
    return e.message
  }
}

// The fee exceptions below, where some of the money goes to a protocol rather than the owner.
const feeCollector = key()
const farm = key()
// Some protocols take their authority's bump as given, so the first one that gives a valid program address.
const validBump = (f) => [...Array(256).keys()].reverse().find((n) => { try { f(n); return true } catch (e) { return false } })
const farmNonce = validBump((n) => R.cropperFarmAuthority(farm, n))
// The first of recover.js's ARMADA_FEE_OWNERS (not exported).
const ARMADA_FEE_OWNER = new PublicKey('7btJUBpZq3pzhYJBF9pkCBJ4xa4de1ZnUeJ4WiA5TiHT')
const zebecFees = R.zebecFeeVault(R.ZEBEC_FEE_OWNER)
const lst = R.LST_POOLS[0]
const lstSource = key()
const stakeAcct = key()
// recover.js's LST_RENT_MAX (not exported): the most rent a stake account it makes may take.
const LST_RENT_MAX = 10000000n
const LST_SEED = 'sbb.money lst 0'
const lstSplit = R.lstWithdrawInstructions({ owner, l: lst, items: [{ kind: 'split', seed: LST_SEED, to: stakeAcct, from: key(), source: lstSource, tokens: 5n, min: 1n, rent: 2282880n, lamports: 1000n }] })
// The pool and token-swap withdrawals below, where all of it goes to the owner.
const saber = R.POOLS[0]
const saberSwap = { nonce: validBump((n) => R.swapAuthority(saber.swap, n)), poolMint: new PublicKey(saber.lpMint), mintA: new PublicKey(saber.a.mint), mintB: new PublicKey(saber.b.mint),
  reservesA: key(), reservesB: key(), adminFeeA: key(), adminFeeB: key() }
const market = key()
const serum = R.serumSettleInstructions({ owner, items: [{ openOrders: acct, market, settle: true, close: true,
  marketState: { baseMint: mint, quoteMint: mint2, bids: key(), asks: key(), eventQueue: key(), baseVault: key(), quoteVault: key(), nonce: BigInt(validBump((n) => R.serumVaultSigner(market, BigInt(n)))) } }] })
const lpSource = key()
const orcaPool = key()
const orcaV2Pool = Object.values(R.AQUAFARM_POOLS)[0]
const orcaWithdraw = (pool, program) => R.orcaV1Instructions({ owner, w: { pool, source: lpSource, lp: 5n, minA: 1n, minB: 1n, program,
  p: { mintA: mint, mintB: mint2, lpMint: mint3, vaultA: key(), vaultB: key(), feeAccount: key(), bump: validBump((n) => R.orcaV1Authority(pool, n, program)) } } })
const aquaFarm = key()
const feeKey = key()
const dbcClaim = (partner) => ({ partner, curve: key(), config: key(), baseMint: mint, baseProgram: R.PROGRAM.token2022, baseVault: key(), quoteMint: mint2, quoteProgram: R.PROGRAM.token, quoteVault: key() })
const stakePoint = R.stakePointInstructions({ owner, feeCollector, feeMissing: new Set([mint.toBase58()]),
  items: [{ v1: false, project: key(), j: { mint, vault: key(), reflectionVault: null, poolId: 1n }, stake: key(), amount: 5n, program: R.PROGRAM.token }] })

// The builders' decoded accounts: any field a builder reads that isn't given is a fresh key.
const state = (given = {}) => new Proxy({ ...given }, { get: (t, p) => (typeof p !== 'string' || p in t || p === 'then' ? t[p] : (t[p] = key())) })
// Accounts a planner read on chain as the owner's (`own`) or as a protocol's fee account (`fees`).
const ownA = key()
const ownB = key()
const ownC = key()
const ownD = key()
const mint4 = key()
const saberLp = new PublicKey(saber.lpMint)
const katanaVault = Object.keys(R.KATANA_VAULTS)[0]
const gemFarm = R.GEM.find((g) => g.farm)
const degodsFarm = key()

// Each case: real instructions (`ixs`), what the planner would pass with them (`args`), and changes to the instruction
// at `at` (default 0) that must be refused. `notOwn` also checks the account must have been read on chain as the owner's;
// `notFee` that a fee account must have been read on chain as the protocol's. `pinned` names, per instruction, the
// accounts the check holds fixed (each changed must be refused), with 'accounts' or 'data' where it fixes their number or
// length; such an instruction must also be refused unsigned (but by `signerFree`: the owner, who signs as the fee payer
// anyway) and with data the page never builds. Every entry of `args` must be one the check needs.
// The checks no case here can fail, each tried by removing it from a copy of recover.js:
// - "no other signer" (Hydra, Formfunction, Fixed Price Sale, Metaplex, Meteora launch curves): the wallet signs only as
//   the owner, and Solana refuses a transaction missing any other signature.
// - the program list at the top and the final "no check for program": each refuses what the other would.
// - PsyFi V1's vault list and PsyOptions' market set: the pair checked next to them (vault and k[10], market and writer
//   mint) holds only for listed ones.
// - Meteora launch curves' token programs: the fee accounts must be the owner's own of the mint, which only the two
//   token programs give.
// - Armada's and Raydium farms' least number of accounts: the last account they need (k[15], k[9]) is checked itself.
// - Raydium lock rewards in threes, Sandglass with no accounts, a Metaplex payout option it cannot read: the checks after
//   them refuse those (the last reward's accounts, the owner as last account, the bytes left over).
// - Aurory's vault against the one derived from its mint: two of recover.js's own constants.
const CASES = [
  {
    name: 'vote account withdrawal',
    ixs: R.voteWithdrawInstructions({ owner, items: [{ vote: acct, lamports: 1000n }] }),
    args: { own: [acct] },
    notOwn: true,
    bad: [['to someone else', to(1)], ['signed by someone else', to(2)], ['not signed', unsigned(2)], ['another vote instruction', (k, d) => { d[0] = 1 }]],
    pinned: { 0: [0, 1, 2, 'accounts', 'data'] },
  },
  {
    name: 'durable nonce withdrawal',
    ixs: R.nonceInstructions({ owner, items: [{ nonce: acct, lamports: 1000n }] }),
    args: { own: [acct] },
    notOwn: true,
    bad: [['to someone else', to(1)], ['signed by someone else', to(4)], ['not signed', unsigned(4)]],
    pinned: { 0: [0, 1, 2, 3, 4, 'accounts', 'data'] },
  },
  {
    name: 'lookup table close',
    ixs: R.altInstructions({ owner, items: [{ table: acct }] }),
    args: { own: [acct] },
    notOwn: true,
    bad: [['to someone else', to(2)], ['signed by someone else', to(1)], ['not signed', unsigned(1)], ['switch off instead', () => ({ data: u32(3) })]],
    pinned: { 0: [0, 1, 2, 'accounts', 'data'] },
  },
  {
    name: 'deploy buffer close',
    ixs: R.bufferCloseInstructions({ owner, items: [{ buffer: acct }] }),
    args: { own: [acct] },
    notOwn: true,
    bad: [['to someone else', to(1)], ['signed by someone else', to(2)], ['not signed', unsigned(2)], ['with a program (closes it)', (k) => ({ keys: [...k, { pubkey: other, isSigner: false, isWritable: true }] })]],
    pinned: { 0: [0, 1, 2, 'accounts', 'data'] },
  },
  {
    name: 'wrapped SOL account close',
    ixs: [new TransactionInstruction({ programId: new PublicKey(R.PROGRAM.token), keys: [{ pubkey: R.ata(owner, WSOL), isSigner: false, isWritable: true }, { pubkey: owner, isSigner: false, isWritable: true }, { pubkey: owner, isSigner: true, isWritable: false }], data: Buffer.from([9]) })],
    args: {},
    bad: [["someone else's account", to(0, R.ata(other, WSOL))], ['to someone else', to(1)], ['signed by someone else', to(2)], ['a transfer instead', () => ({ data: Buffer.concat([Buffer.from([3]), u64(1)]) })]],
    pinned: { 0: [0, 1, 2, 'data'] },
    signerFree: { 0: [2] },
  },
  {
    name: 'Token-2022 fees, from the mint',
    ixs: R.withheldInstructions({ owner, items: [{ mint, fromMint: true, sources: [acct] }] }),
    args: { mints: [mint] },
    bad: [["into the owner's account of the older token program", to(1, R.ata(owner, mint))],
      ["to someone else's account", to(1, t22Ata(other))], ['signed by someone else', to(2)], ['not signed', unsigned(2)], ['a mint not read on chain', (k) => { k[0].pubkey = key(); k[1].pubkey = t22Ata(owner, k[0].pubkey) }]],
    pinned: { 0: [0, 1, 2, 'accounts', 'data'], 1: [0, 1, 2, 'accounts', 'data'] },
  },
  {
    name: 'Token-2022 fees, from token accounts',
    ixs: R.withheldInstructions({ owner, items: [{ mint, fromMint: true, sources: [acct] }] }),
    args: { mints: [mint] },
    at: 1,
    bad: [["to someone else's account", to(1, t22Ata(other))], ['signed by someone else', to(2)], ['a token account signing', (k) => { k[3].isSigner = true }]],
  },
  {
    name: 'marketplace fee account withdrawal',
    ixs: R.ahFeesInstructions({ owner, items: [{ house: SOL_HOUSE, mint: WSOL, fee: 5n, treasury: 7n, dest: owner }] }),
    args: {},
    bad: [['to someone else', to(1)], ['signed by someone else', to(0)], ['not signed', unsigned(0)], ['another fee account', to(2)]],
    pinned: { 0: [0, 1, 2, 3, 4, 'accounts', 'data'], 1: [0, 1, 2, 3, 4, 5, 6, 'accounts', 'data'] },
  },
  {
    name: 'marketplace treasury withdrawal',
    ixs: R.ahFeesInstructions({ owner, items: [{ house: SOL_HOUSE, mint: WSOL, fee: 5n, treasury: 7n, dest: owner }] }),
    args: {},
    at: 1,
    bad: [['to someone else', to(2)], ["to someone else's token account", to(2, R.ata(other, WSOL))], ['signed by someone else', to(1)], ['not signed', unsigned(1)], ['another treasury', to(3)]],
  },
  {
    name: 'token account opening',
    ixs: R.ahFeesInstructions({ owner, items: [{ house: SOL_HOUSE, mint, create: true, fee: 0n, treasury: 7n, dest: R.ata(owner, mint) }] }),
    args: { mints: [mint] },
    bad: [['for someone else', to(2)], ["an account not read as the owner's", to(1)], ['paid by someone else', to(0)]],
    pinned: { 0: [0, 1, 2, 'data'] },
    signerFree: { 0: [0] },
  },
  {
    name: 'marketplace treasury withdrawal, in a token',
    ixs: R.ahFeesInstructions({ owner, items: [{ house: SOL_HOUSE, mint, fee: 0n, treasury: 7n, dest: R.ata(owner, mint) }] }),
    args: {},
    bad: [["to someone else's token account", to(2, R.ata(other, mint))], ['to someone else', to(2)]],
    pinned: { 0: [0, 1, 2, 3, 4, 5, 6, 'accounts', 'data'] },
  },
  {
    name: 'priority fee',
    ixs: R.computeBudget('vote'),
    args: {},
    at: 1,
    bad: [['a higher price', (k, d) => { d.writeBigUInt64LE(d.readBigUInt64LE(1) + 1n, 1) }], ['an unknown compute budget instruction', (k, d) => { d[0] = 9 }]],
  },
  {
    name: 'Friktion withdrawal',
    ixs: R.friktionInstructions({ owner, volt: key(), v: { vaultMint: mint2, depositMint: mint, vaultAuthority: key(), depositPool: key(), round: 3n }, shares: 5n }),
    args: { mints: [mint, mint2] },
    at: 2,
    bad: [['its fee to someone else', to(15, R.ata(other, mint))], ['to someone else', to(9, R.ata(other, mint))], ['shares from someone else', to(10, R.ata(other, mint2))]],
    pinned: { 2: [0, 1, 2, 9, 10, 15, 'data'] },
    signerFree: { 2: [1] },
  },
  {
    name: 'Cropper farm withdrawal',
    ixs: R.cropperFarmInstructions({ owner, f: { farm, fd: { lpMint: mint2, rewardMint: mint, nonce: farmNonce, lpVault: key(), rewardVault: key() }, record: key(), amount: 5n } }),
    args: { mints: [mint, mint2] },
    at: 2,
    bad: [['its fee to someone else', to(9, R.ata(other, mint))], ['the LP to someone else', to(4, R.ata(other, mint2))], ['the reward to someone else', to(6, R.ata(other, mint))]],
    pinned: { 2: [2, 4, 6, 9, 10, 'data'] },
  },
  {
    name: 'PsyFi withdrawal',
    ixs: R.psyfiInstructions({ owner, groups: [{ vault: R.PSYFI_VAULTS[0], v: { mint, collateral: key(), feeAccount: R.ata(R.PSYFI_FEE_OWNER, mint), shareMint: mint2 }, claims: [], exits: [], stakes: [],
      withdraws: [{ source: R.ata(owner, mint2), shares: 5n }] }] }),
    args: { mints: [mint, mint2] },
    at: 1,
    bad: [['its fee to someone else', to(5, R.ata(other, mint))], ['to someone else', to(2, R.ata(other, mint))], ['shares from someone else', to(3, R.ata(other, mint2))]],
    pinned: { 1: [0, 1, 2, 3, 5, 'accounts', 'data'] },
  },
  {
    name: 'Armada withdrawal',
    ixs: R.armadaInstructions({ owner, items: [{ vault: key(), v: { mintA: mint, mintB: mint2, lpMint: mint3, vaultA: key(), vaultB: key(), bundleAccount: key(), clp: key(), feeOwner: ARMADA_FEE_OWNER },
      pool: { vaultA: key(), vaultB: key() }, positions: [], source: R.ata(owner, mint3), lp: 5n, minA: 1n, minB: 1n }] }),
    args: { mints: [mint, mint2, mint3] },
    at: 2,
    bad: [['without its last account', (k) => ({ keys: k.slice(0, -1) })], ['its first fee to someone else', to(13, R.ata(other, mint))], ['its second fee to someone else', to(14, R.ata(other, mint2))], ['to someone else', to(1, R.ata(other, mint))]],
    pinned: { 2: [0, 1, 2, 3, 9, 13, 14, 15, 'accounts', 'data'] },
  },
  {
    name: 'Strata sale',
    ixs: R.strataSellInstructions({ owner, items: [{ bonding: key(), b: { curve: key(), baseMint: mint, targetMint: mint2, baseStorage: key(), sellBaseRoyalties: feeCollector, sellTargetRoyalties: acct }, source: lstSource, amount: 5n, min: 1n }] }),
    args: { mints: [mint], own: [lstSource], fees: [feeCollector, acct] },
    at: 1,
    notOwn: true,
    notFee: true,
    bad: [['its fee to someone else', to(5)], ['its other fee to someone else', to(8)], ['to someone else', to(12, R.ata(other, mint))]],
    pinned: { 1: [5, 6, 7, 8, 9, 11, 12, 'accounts', 'data'] },
  },
  {
    name: 'Zebec SOL stream',
    ixs: R.zebecStreamInstructions({ owner, items: [{ stream: key(), sender: key(), mint: null, feeOwner: R.ZEBEC_FEE_OWNER }] }),
    args: { fees: [zebecFees] },
    notFee: true,
    bad: [['its fee to someone else', to(7)], ['to someone else', to(2)]],
    pinned: { 0: [0, 1, 2, 4, 5, 6, 7, 8, 'accounts', 'data'] },
  },
  {
    name: 'Zebec token stream',
    ixs: R.zebecStreamInstructions({ owner, items: [{ stream: key(), sender: key(), mint, feeOwner: R.ZEBEC_FEE_OWNER }] }),
    args: { fees: [zebecFees, R.ata(zebecFees, mint)] },
    notFee: true,
    bad: [['from the vault of someone else', (k) => { k[0].pubkey = other; k[13].pubkey = R.ata(other, k[12].pubkey) }], ["a fee account not its fee owner's", to(15, ownA), { fees: [zebecFees, ownA] }],
      ['its fee to someone else', to(15, R.ata(other, mint))], ['to someone else', to(14, R.ata(other, mint))], ['signed by someone else', to(1)]],
    pinned: { 0: [0, 1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 'accounts', 'data'] },
  },
  {
    name: 'MeanFi stream withdrawal',
    ixs: R.meanfiInstructions({ owner, items: [{ stream: acct, treasury: key(), mint, amount: 5n }] }),
    args: { mints: [mint], own: [acct] },
    notOwn: true,
    bad: [["to the owner's account of another token", to(2, R.ata(owner, new PublicKey(saber.a.mint)))], ['its fee to someone else', to(8, R.ata(other, mint))], ['to another fee treasury', to(7)], ['to someone else', to(2, R.ata(other, mint))]],
    pinned: { 0: [0, 1, 2, 3, 6, 7, 8, 9, 10, 11, 12, 'accounts', 'data'] },
  },
  {
    name: 'StakePoint withdrawal',
    ixs: stakePoint,
    args: { mints: [mint], fees: [feeCollector] },
    at: 2,
    notFee: true,
    bad: [['another mint than its data names', (k) => { k[8].pubkey = mint2; k[4].pubkey = R.ataOf(owner, mint2, k[10].pubkey); k[5].pubkey = R.ataOf(k[6].pubkey, mint2, k[10].pubkey) }],
      ['another token program', (k) => { k[10].pubkey = other; k[4].pubkey = R.ataOf(owner, k[8].pubkey, other); k[5].pubkey = R.ataOf(k[6].pubkey, k[8].pubkey, other) }],
      ['to someone else', to(4, R.ata(other, mint))], ['its fee to someone else', (k) => { k[6].pubkey = other; k[5].pubkey = R.ata(other, mint) }], ['its fee to another account', to(5)]],
    pinned: { 2: [0, 4, 5, 6, 8, 9, 10, 11, 'accounts', 'data'] },
  },
  {
    name: "StakePoint fee collector's account opening",
    ixs: stakePoint,
    args: { mints: [mint], fees: [feeCollector] },
    at: 1,
    notFee: true,
    bad: [['for someone else', (k) => { k[1].pubkey = R.ata(other, mint); k[2].pubkey = other }], ['paid by someone else', to(0)]],
    pinned: { 0: [0, 1, 2, 'data'], 1: [0, 1, 2, 3, 5, 'data'] },
    signerFree: { 0: [0], 1: [0] },
  },
  {
    name: 'stake pool withdrawal as SOL',
    ixs: R.lstWithdrawInstructions({ owner, l: lst, items: [{ kind: 'sol', source: lstSource, tokens: 5n, min: 1n }] }),
    args: { own: [lstSource] },
    notOwn: true,
    bad: [['to someone else', to(5)], ['its fee to someone else', to(6)], ['signed by someone else', to(2)]],
    pinned: { 0: [0, 1, 2, 3, 4, 5, 6, 7, 11, 'accounts', 'data'] },
  },
  {
    name: 'stake account making',
    ixs: lstSplit,
    args: { own: [lstSource, stakeAcct] },
    notOwn: true,
    bad: [['another system instruction', (k, d) => { d.writeUInt32LE(0, 0) }], ['based on someone else', (k, d) => { d.set(other.toBytes(), 4) }],
      ['a bigger account', (k, d) => { d.writeBigUInt64LE(201n, 52 + Number(d.readBigUInt64LE(36))) }], ['owned by another program', (k, d) => { d.set(other.toBytes(), 60 + Number(d.readBigUInt64LE(36))) }],
      ['more rent than expected', (k, d) => { d.writeBigUInt64LE(LST_RENT_MAX + 1n, 44 + LST_SEED.length) }], ['paid by someone else', to(0)]],
    pinned: { 0: [0, 1, 'accounts', 'data'] },
  },
  {
    name: 'stake pool withdrawal as stake',
    ixs: lstSplit,
    args: { own: [lstSource, stakeAcct] },
    at: 1,
    bad: [['its fee to someone else', to(8)], ['into someone else\'s stake account', to(4)], ['with someone else as its authority', to(5)]],
    pinned: { 1: [0, 1, 2, 4, 5, 6, 7, 8, 9, 11, 12, 'accounts', 'data'] },
  },
  {
    name: 'stake withdrawal',
    ixs: lstSplit,
    args: { own: [lstSource, stakeAcct] },
    at: 2,
    bad: [['to someone else', to(1)], ['signed by someone else', to(4)], ['from a stake account not made for the owner', to(0)]],
    pinned: { 2: [0, 1, 2, 3, 4, 'accounts', 'data'] },
  },
  {
    name: 'stake deactivation',
    ixs: R.lstWithdrawInstructions({ owner, l: lst, items: [{ kind: 'unstake', seed: LST_SEED, to: stakeAcct, from: key(), source: lstSource, tokens: 5n, min: 1n, rent: 2282880n }] }),
    args: { own: [lstSource, stakeAcct] },
    at: 2,
    bad: [['signed by someone else', to(2)], ['from a stake account not made for the owner', to(0)]],
    pinned: { 2: [0, 1, 2, 'accounts', 'data'] },
  },
  {
    name: 'Saber withdrawal',
    ixs: R.saberWithdrawInstructions({ owner, swap: saber.swap, swapState: saberSwap, lpAmount: 5n, minA: 1n, minB: 1n }),
    args: {},
    at: 2,
    bad: [['the first token to someone else', to(7, R.ata(other, saberSwap.mintA))], ['the second token to someone else', to(8, R.ata(other, saberSwap.mintB))],
      ['LP from someone else', to(4, R.ata(other, saberSwap.poolMint))], ['signed by someone else', to(2)], ['an unknown pool', to(0)]],
    pinned: { 2: [0, 2, 4, 7, 8, 'data'] },
    signerFree: { 2: [2] },
  },
  {
    name: 'Serum settle',
    ixs: serum,
    args: { mints: [mint, mint2] },
    at: 2,
    bad: [['the coin to someone else', to(5, R.ata(other, mint))], ['the price token to someone else', (k) => { k[6].pubkey = k[9].pubkey = R.ata(other, mint2) }], ['the rebate to someone else', to(9, R.ata(other, mint2))],
      ['signed by someone else', to(2)], ['not signed', unsigned(2)]],
    pinned: { 2: [2, 5, 6, 9, 'data'], 3: [1, 2, 'data'] },
  },
  {
    name: 'Serum trading account close',
    ixs: serum,
    args: { mints: [mint, mint2] },
    at: 3,
    bad: [['its rent to someone else', to(2)], ['signed by someone else', to(1)], ['not signed', unsigned(1)]],
  },
  {
    name: 'Almond withdrawal',
    ixs: R.almondInstructions({ owner, items: [{ record: key(), pool: key(), config: key(), lpMint: mint, amount: 5n }] }),
    args: { mints: [mint] },
    at: 1,
    bad: [['to someone else', to(4, R.ata(other, mint))], ['signed by someone else', to(0)], ['not signed', unsigned(0)]],
    pinned: { 1: [0, 4, 'data'] },
  },
  {
    name: 'Orca withdrawal',
    ixs: orcaWithdraw(orcaPool, R.PROGRAM.orcaV1),
    args: { mints: [mint, mint2], own: [lpSource] },
    at: 2,
    notOwn: true,
    bad: [['the first token to someone else', to(7, R.ata(other, mint))], ['the second token to someone else', to(8, R.ata(other, mint2))], ['signed by someone else', to(2)], ['not signed', unsigned(2)]],
    pinned: { 2: [2, 4, 7, 8, 'data'] },
  },
  {
    name: 'Orca v2 withdrawal',
    ixs: orcaWithdraw(orcaV2Pool, R.PROGRAM.orcaV2),
    args: { mints: [mint, mint2], own: [lpSource] },
    at: 2,
    bad: [['from an unknown pool', to(0)], ['to someone else', to(7, R.ata(other, mint))]],
    pinned: { 2: [0, 2, 4, 7, 8, 'data'] },
  },
  {
    name: 'Aquafarm withdrawal',
    ixs: R.aquafarmInstructions({ owner, a: { farm: aquaFarm, record: key(), source: lpSource, rewardMint: mint2, amount: 5n,
      fd: { baseMint: mint, baseVault: key(), farmMint: mint3, rewardVault: key(), nonce: validBump((n) => R.aquafarmAuthority(aquaFarm, n)) } } }),
    args: { mints: [mint, mint2], own: [lpSource] },
    at: 2,
    notOwn: true,
    bad: [['the base tokens to someone else', to(1, R.ata(other, mint))], ['the reward to someone else', to(9, R.ata(other, mint2))], ['signed by someone else', to(0)], ['burned by someone else', to(5)]],
    pinned: { 2: [0, 1, 4, 5, 9, 'data'] },
  },
  {
    name: 'Raydium locked liquidity fees',
    ixs: R.raydiumLockInstructions({ owner, items: [{ cp: true, feeAccount: feeKey, lock: key(), pool: key(), lpMint: mint3, mints: [mint, mint2], programs: [R.PROGRAM.token, R.PROGRAM.token], vaults: [key(), key()] }] }),
    args: { mints: [mint, mint2] },
    bad: [['the first token to someone else', to(8, R.ata(other, mint))], ['the second token to someone else', to(9, R.ata(other, mint2))], ['signed by someone else', to(1)],
      ['not signed', unsigned(1)], ['its Fee Key writable', (k) => { k[2].isWritable = true }]],
    pinned: { 0: [0, 1, 4, 5, 8, 9, 12, 13, 15, 16, 17, 'accounts', 'data'] },
  },
  {
    name: 'Raydium locked position fees',
    ixs: R.raydiumLockInstructions({ owner, items: [{ cp: false, feeAccount: feeKey, lock: key(), lockedNftAccount: key(), position: key(), pool: key(), protocolPosition: key(), vaults: [key(), key()],
      tickArrays: [key(), key()], mints: [mint, mint2], programs: [R.PROGRAM.token, R.PROGRAM.token2022], bitmap: null, rewards: [{ vault: key(), mint: mint3, program: R.PROGRAM.token }] }] }),
    args: { mints: [mint, mint2, mint3] },
    bad: [['the first token to someone else', to(13, R.ata(other, mint))], ['the second token to someone else', to(14, t22Ata(other, mint2))], ['the reward to someone else', to(21, R.ata(other, mint3))],
      ['signed by someone else', to(1)], ['its Fee Key writable', (k) => { k[2].isWritable = true }]],
    pinned: { 0: [0, 1, 4, 13, 14, 15, 16, 17, 18, 19, 21, 22, 'accounts', 'data'] },
  },
  {
    name: 'Meteora launch curve creator fees',
    ixs: R.dbcFeeInstructions({ owner, items: [dbcClaim(false)] }),
    args: { mints: [mint, mint2] },
    bad: [['another quote token program', (k) => { k[10].pubkey = other; k[3].pubkey = R.ataOf(owner, k[7].pubkey, other) }],
      ['taking some of the quote token', (k, d) => { d.writeBigUInt64LE(1n, 16) }],
      ['the fees to someone else', to(3, R.ata(other, mint2))], ["someone else's coin account", to(2, t22Ata(other, mint))], ['signed by someone else', to(8)], ['not signed', unsigned(8)],
      ['taking some of the coin', (k, d) => { d.writeBigUInt64LE(1n, 8) }],
      ['the coin account under the other token program', to(2, R.ata(owner, mint))], ['the fee account under the other token program', to(3, t22Ata(owner, mint2))],
      ['a coin not read on chain', (k) => { k[6].pubkey = key(); k[2].pubkey = t22Ata(owner, k[6].pubkey) }],
      ['a quote token not read on chain', (k) => { k[7].pubkey = key(); k[3].pubkey = R.ata(owner, k[7].pubkey) }]],
    pinned: { 0: [0, 2, 3, 6, 7, 8, 9, 10, 11, 12, 'accounts', 'data'] },
  },
  {
    name: 'Meteora launch curve launchpad fees',
    ixs: R.dbcFeeInstructions({ owner, items: [dbcClaim(true)] }),
    args: { mints: [mint, mint2] },
    bad: [['the fees to someone else', to(4, R.ata(other, mint2))], ['signed by someone else', to(9)]],
    pinned: { 0: [0, 3, 4, 7, 8, 9, 10, 11, 12, 13, 'accounts', 'data'] },
  },
  {
    name: 'Token-2022 coin account close after a launch curve claim',
    ixs: R.dbcFeeInstructions({ owner, items: [dbcClaim(false)], create: [[mint, R.PROGRAM.token2022]] }),
    args: { mints: [mint, mint2] },
    at: 2,
    bad: [['its rent to someone else', to(1)], ['closed by someone else', to(2)], ['not signed', unsigned(2)], ["someone else's account", to(0, t22Ata(other, mint))]],
    pinned: { 2: [0, 1, 2, 'accounts', 'data'] },
  },
  {
    name: 'Sunny vault withdrawal',
    ixs: R.sunnyClaimInstructions({ owner, pool: saber.sunnyPool, poolState: state({ vendorMint: saberLp }), vaultState: { internalBalance: 5n, vendorBalance: 5n } }),
    pinned: { 1: [0], 2: [0], 3: [0, 4, 'data'] },
  },
  {
    name: 'Sunny older farm withdrawal',
    ixs: R.olderClaimInstructions({ owner, pool: saber.olderPool, poolState: state({ lpMint: saberLp }), vaultState: state({ stakedBalance: 5n }), farmer: key(), farmerState: state() }),
    pinned: { 1: [0, 'data'], 2: [0, 5, 'data'] },
  },
  {
    name: 'Jet v2 withdrawal',
    ixs: R.jetV2Instructions({ owner, margin: R.jetMarginOf(owner), pools: [{ pool: key(), p: state({ tokenMint: mint }) }], refresh: true }),
    args: { mints: [mint] },
    at: 2,
    bad: [['from a margin account of someone else', (k) => { k[1].pubkey = other; k[4].pubkey = other }], ['a partial withdrawal', (k, d) => { d.writeBigUInt64LE(5n, 21) }],
      ['another kind of withdrawal', (k, d) => { d[20] = 1 }], ['another pool instruction', (k, d) => { d[12] ^= 1 }], ['a wrong inner length', (k, d) => { d.writeUInt32LE(99, 8) }],
      ['a longer pool instruction', (k, d) => ({ data: Buffer.concat([d.subarray(0, 8), Buffer.from([18, 0, 0, 0]), d.subarray(12), Buffer.from([0])]) })]],
    pinned: { 1: [0, 1, 'data'], 2: [0, 1, 2, 4, 9, 'data'] },
  },
  {
    name: 'Jet v1 withdrawal',
    ixs: R.jetV1Instructions({ owner, kind: 'withdraw', reserves: [{ reserve: key(), r: state({ tokenMint: mint }), notes: 5n }], refresh: [{ reserve: key(), r: state() }] }),
    args: { mints: [mint] },
    pinned: { 1: [0, 'data'], 2: [0, 2, 5, 6, 7, 'data'] },
  },
  {
    name: 'Jet v1 collateral withdrawal',
    ixs: R.jetV1Instructions({ owner, kind: 'collateral', reserves: [{ reserve: key(), r: state({ tokenMint: mint }), notes: 5n }], refresh: [] }),
    pinned: { 0: [0, 2, 3, 4, 5, 6, 'data'] },
  },
  {
    name: 'Atrix withdrawal',
    ixs: (() => {
      const market = key()
      return R.atrixInstructions({ owner, lp: 5n, a: { pool: key(), coinMint: mint, pcMint: mint2, p: state({ market, lpMint: mint3 }),
        m: state({ nonce: BigInt(validBump((n) => R.serumVaultSigner(market, BigInt(n)))) }) } })
    })(),
    args: { mints: [mint, mint2, mint3] },
    pinned: { 2: [0, 4, 'data'], 3: [0, 5, 6, 7, 8, 'data'], 4: [0, 13, 'data'], 5: [0, 13, 'data'], 6: [0, 13, 'data'] },
    signerFree: { 2: [4], 4: [13], 5: [13], 6: [13] },
  },
  {
    name: 'Katana deposit claim and completed withdrawal',
    ixs: R.katanaInstructions({ owner, k: { vault: katanaVault, v: state({ shareMint: mint, underlyingMint: mint2 }), priceAccount: R.KATANA_VAULTS[katanaVault], create: true, claim: true, complete: true, close: true } }),
    args: { mints: [mint, mint2] },
    bad: [['an unlisted vault', (k) => { k[1].pubkey = other; k[0].pubkey = R.katanaRecord(owner, other)[0] }]],
    pinned: { 0: [0, 1, 2, 3, 'data'], 2: [0, 1, 2, 6, 8, 'data'], 4: [0, 1, 2, 7, 9, 'data'], 5: [0, 1, 2, 'data'] },
  },
  {
    name: 'Katana share withdrawal',
    ixs: R.katanaInstructions({ owner, k: { vault: katanaVault, v: state({ shareMint: mint, underlyingMint: mint2 }), priceAccount: R.KATANA_VAULTS[katanaVault], withdraw: true } }),
    args: { mints: [mint, mint2] },
    pinned: { 1: [0, 3, 6, 7, 8, 10, 'data'] },
  },
  {
    name: 'Cropper withdrawal',
    ixs: (() => {
      const pool = new PublicKey(R.CROPPER_POOLS[Object.keys(R.CROPPER_POOLS)[0]])
      return R.cropperInstructions({ owner, w: { pool, source: ownA, lp: 5n, minA: 1n, minB: 1n, p: state({ mintA: mint, mintB: mint2, nonce: validBump((n) => R.cropperAuthority(pool, n)) }) } })
    })(),
    args: { mints: [mint, mint2], own: [ownA] },
    pinned: { 2: [0, 2, 3, 5, 8, 9, 'data'] },
  },
  {
    name: 'Crema position withdrawal',
    ixs: R.cremaInstructions({ owner, c: { pool: new PublicKey(R.CREMA_POOLS[0]), p: state({ mintA: mint, mintB: mint2, tickSpacing: 8 }), position: key(), pos: { lower: -16, upper: 16, liquidity: 5n }, nftAccount: key(), minA: 1n, minB: 1n } }),
    args: { mints: [mint, mint2] },
    pinned: { 2: [0, 1, 4, 5, 'data'], 3: [0, 1, 4, 5, 'data'] },
  },
  {
    name: 'Atrix farm unstake',
    ixs: R.atrixFarmInstructions({ owner, u: { farm: key(), fd: state({ lpMint: mint }), crop: key(), cd: state({ rewardMint: mint2 }), staker: key(), stakerCrop: key(), amount: 5n } }),
    args: { mints: [mint, mint2] },
    pinned: { 2: [6, 7, 8, 'data'] },
  },
  {
    name: 'Formfunction edition sale close',
    ixs: R.formfunctionInstructions({ owner, house: { key: new PublicKey(R.FF_SOL_HOUSE), authority: key() }, items: [{ mint, distributor: R.ffDistributorOf(mint), nft: key() }] }),
    args: { mints: [mint], own: [R.ffDistributorOf(mint)] },
    pinned: { 1: [0, 1, 2, 4, 6, 7, 8, 'accounts', 'data'], 2: [0, 1, 2, 4, 5, 'accounts', 'data'] },
  },
  {
    name: 'Hydra member payout',
    ixs: R.hydraInstructions({ owner, items: [{ fanout: key(), holding: key() }] }),
    bad: [['a token payout', (k, d) => { d[8] = 1 }]],
    pinned: { 0: [0, 1, 2, 3, 7, 8, 9, 10, 11, 'accounts', 'data'] },
  },
  {
    name: 'Hydra NFT member payout',
    ixs: R.hydraInstructions({ owner, items: [{ fanout: key(), holding: key(), mint, tokenAccount: ownA }] }),
    args: { own: [ownA] },
    pinned: { 0: [0, 1, 2, 3, 4, 5, 9, 10, 11, 12, 13, 'accounts', 'data'] },
  },
  {
    name: 'Fixed Price Sale close and withdrawal',
    ixs: R.fixedPriceInstructions({ owner, mint, items: [{ market: ownA, close: true, k: state(), metadata: key(), primary: true }] }),
    args: { mints: [mint], own: [ownA] },
    pinned: { 1: [0, 1, 2, 'accounts', 'data'], 2: [0, 6, 7, 8, 9, 10, 11, 12, 13, 14, 'accounts', 'data'] },
  },
  {
    name: 'Fixed Price Sale withdrawal in SOL',
    ixs: R.fixedPriceInstructions({ owner, mint: R.PROGRAM.system, items: [{ market: ownA, k: state(), metadata: key() }] }),
    args: { own: [ownA] },
    pinned: { 0: [0, 6, 7, 8, 9, 10, 11, 12, 13, 14, 'data'] },
  },
  {
    name: 'Metaplex storefront bid claim and payout',
    ixs: (() => {
      const m = state({ acceptPayment: ownB, am: ownC })
      const claim = state()
      const payout = state({ winner: null, item: null, creator: null })
      const build = () => R.mplSalesInstructions({ owner, mint, units: [{ m, claims: [claim], payouts: [payout] }] })
      const pay = build().find((x) => x.programId.toBase58() === R.PROGRAM.metaplex && x.data[0] === 7)
      payout.ticket = R.mplTicket(m.am, 'participation', '0', 'auctioneer', pay.keys[7].pubkey, owner)
      return build()
    })(),
    args: { mints: [mint], own: [ownB, ownC] },
    at: 2,
    bad: [['payout options for a winner with no item', (k, d) => { k[3].pubkey = R.mplTicket(k[2].pubkey, '0', '0', 'auctioneer', k[7].pubkey, owner); return { data: Buffer.from([7, 1, 0, 0, 0]) } }],
      ['an auction manager not read on chain', (k) => { k[2].pubkey = other; k[3].pubkey = R.mplTicket(other, 'participation', '0', 'auctioneer', k[7].pubkey, owner) }]],
    pinned: { 1: [0, 3, 9, 10, 11, 'accounts', 'data'], 2: [0, 1, 2, 3, 4, 7, 11, 12, 13, 'accounts', 'data'] },
  },
  {
    name: 'Metaplex auction prize claim',
    ixs: R.mplNftInstructions({ owner, n: state({ mint, type: 0 }) }),
    args: { mints: [mint] },
    pinned: { 1: [0, 2, 3, 7, 8, 9, 10, 11, 12, 13, 'accounts', 'data'] },
    signerFree: { 1: [10] },
  },
  {
    name: 'Metaplex auction prize claim with full rights',
    ixs: R.mplNftInstructions({ owner, n: state({ mint, type: 1 }) }),
    args: { mints: [mint] },
    pinned: { 1: [0, 2, 3, 7, 8, 9, 10, 11, 12, 13, 18, 'accounts', 'data'] },
    signerFree: { 1: [10, 18] },
  },
  {
    name: 'Metaplex auction bid cancel',
    ixs: R.mplAuctionInstructions({ owner, items: [{ pot: key(), potToken: key(), auction: key(), vault: key() }] }),
    pinned: { 1: [0, 1, 'data'] },
  },
  {
    name: 'marketplace offer deposit withdrawal',
    ixs: R.auctionHouseInstructions({ owner, items: [{ house: key() }] }),
    pinned: { 0: [0, 1, 2, 'data'] },
  },
  {
    name: 'Solanart bid cancel',
    ixs: R.solanartInstructions({ owner, items: [{ offer: key(), creator: ownA, mint }] }),
    args: { own: [ownA] },
    pinned: { 0: [0, 2, 'data'] },
  },
  {
    name: 'Francium withdrawal with rewards',
    ixs: (() => {
      const pool = key()
      return R.franciumInstructions({ owner, f: { reserve: new PublicKey(Object.values(R.FRANCIUM_RESERVES)[0]), r: state({ shareMint: mint, liqMint: mint2 }), shares: 5n,
        farm: { record: key(), rewardMintA: mint3, rewardMintB: mint3, pool, amount: 5n, p: state({ authority: PublicKey.findProgramAddressSync([pool.toBuffer()], new PublicKey(R.PROGRAM.franciumFarm))[0] }) } } })
    })(),
    args: { mints: [mint, mint2, mint3] },
    pinned: { 3: [0, 1, 'accounts', 'data'], 4: [0, 2, 3, 4, 5, 6, 'accounts', 'data'], 5: [0, 1, 2, 5, 6, 7, 'accounts', 'data'] },
  },
  {
    name: 'Hubble stability pool withdrawal and harvest',
    ixs: R.hubbleInstructions({ owner, provider: key(), items: [{ kind: 'withdraw', amount: 5n }, { kind: 'harvest', t: R.HUBBLE_TOKENS[1] }] }),
    args: { mints: [R.HUBBLE.usdh, R.HUBBLE.hbbMint, R.HUBBLE_TOKENS[1].mint] },
    at: 5,
    bad: [['a token the pool does not pay', (k, d) => { d[8] = 99 }]],
    pinned: { 3: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 'accounts', 'data'], 4: [0, 2, 3, 4, 5, 6, 7, 8, 9, 'accounts', 'data'], 5: [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 'accounts', 'data'] },
  },
  {
    name: 'PsyFi V1 claims and exit',
    ixs: (() => {
      const [v1, vault] = Object.entries(R.PSYFI_V1_VAULTS)[0].map((x) => new PublicKey(x))
      return R.psyfiInstructions({ owner, groups: [{ vault, v: state({ shareMint: mint3, mint, quoteMint: mint2 }), stakes: [], withdraws: [],
        claims: [{ v1, w: state({ shareMint: mint3 }), deposit: true, receipt: key(), epoch: key() }, { v1, w: state({ mint, quoteMint: mint2 }), receipt: key(), epoch: key() }],
        exits: [{ v1, w: state({ mint, quoteMint: mint2 }), source: ownA }] }] })
    })(),
    args: { mints: [mint, mint2, mint3], own: [ownA] },
    pinned: { 3: [0, 2, 4, 'accounts', 'data'], 4: [0, 2, 3, 6, 'accounts', 'data'], 5: [0, 1, 2, 3, 4, 9, 10, 'accounts', 'data'] },
  },
  {
    name: 'PsyFi staking unstake and reward',
    ixs: (() => {
      const [pool, rewardPool] = Object.entries(R.PSY_STAKE_POOLS)[0].map((x) => new PublicKey(x))
      return R.psyfiInstructions({ owner, groups: [{ vault: key(), v: state({ shareMint: mint3 }), claims: [], exits: [], withdraws: [],
        stakes: [{ pool, sp: state(), staked: 5n, reward: { pool: rewardPool, from: 0, to: 1, mint, allocated: key() } }] }] })
    })(),
    args: { mints: [mint, mint3] },
    at: 3,
    bad: [['an unlisted pool', (k) => { k[1].pubkey = other; k[2].pubkey = R.psyStakingRecord(owner, other) }]],
    pinned: { 2: [0, 1, 2, 3, 6, 'accounts', 'data'], 3: [0, 1, 2, 3, 'accounts', 'data'] },
  },
  {
    name: 'PsyOptions expired option close and burn',
    ixs: (() => {
      const [writerMint, market] = Object.entries(R.PSY_AMERICAN_MARKETS)[0].map((x) => new PublicKey(x))
      return R.psyAmericanInstructions({ owner, items: [{ market, m: state({ writerMint, underlyingMint: mint, quoteMint: mint2 }), source: ownA, close: 5n, burn: 5n }] })
    })(),
    args: { mints: [mint, mint2], own: [ownA] },
    pinned: { 2: [0, 1, 2, 3, 5, 'accounts', 'data'], 3: [0, 1, 2, 3, 5, 'accounts', 'data'] },
  },
  {
    name: 'Raydium pool creator fees',
    ixs: R.raydiumCreatorFeeInstructions({ owner, items: [{ pool: key(), config: key(), vaults: [key(), key()], mints: [mint, mint2], programs: [R.PROGRAM.token, R.PROGRAM.token2022] }] }),
    args: { mints: [mint, mint2] },
    pinned: { 0: [0, 1, 3, 6, 7, 8, 9, 10, 11, 12, 13, 14, 'accounts', 'data'] },
  },
  {
    name: 'LaunchLab creator fees',
    ixs: R.launchlabClaimInstructions({ owner, items: [{ vault: R.launchlabFeeVault(owner, mint), mint, program: R.PROGRAM.token }] }),
    args: { mints: [mint] },
    pinned: { 0: [0, 1, 2, 3, 4, 5, 6, 7, 'accounts', 'data'] },
  },
  {
    name: 'Quarry withdrawal',
    ixs: (() => {
      const quarry = key()
      return R.quarryWithdrawInstructions({ owner, have: [], items: [{ miner: R.minerOf(quarry, owner), quarry, vault: key(), mint, amount: 5n, rewarder: Object.keys(R.QUARRY_UNLISTED)[0] }] })
    })(),
    args: { mints: [mint] },
    pinned: { 1: [0, 1, 2, 4, 5, 6, 'accounts', 'data'] },
  },
  {
    name: 'Raydium farm withdrawal',
    ixs: (() => {
      const farm = key()
      const nonce = validBump((n) => PublicKey.createProgramAddressSync([farm.toBuffer(), Uint8Array.of(n)], new PublicKey(R.PROGRAM.raydiumFarmV5)))
      return R.raydiumFarmInstructions({ owner, have: [], items: [{ program: R.PROGRAM.raydiumFarmV5, v: 5, farm, lpMint: mint, rewardMints: [mint2, mint3], deposited: 5n,
        ledgers: [{ key: ownA }], f: state({ nonce, rewardVaults: [key(), key()] }) }] })
    })(),
    args: { mints: [mint, mint2, mint3], own: [ownA] },
    pinned: { 3: [0, 1, 2, 3, 4, 'accounts', 'data'], 4: [0, 2, 3, 4, 6, 8, 9, 10, 12, 'accounts', 'data'] },
  },
  {
    name: 'Raydium v3 farm withdrawal',
    ixs: (() => {
      const farm = key()
      const nonce = validBump((n) => PublicKey.createProgramAddressSync([farm.toBuffer(), Uint8Array.of(n)], new PublicKey(R.PROGRAM.raydiumFarmV3)))
      return R.raydiumFarmInstructions({ owner, have: [], items: [{ program: R.PROGRAM.raydiumFarmV3, v: 3, farm, lpMint: mint, rewardMints: [mint2], deposited: 5n,
        ledgers: [{ key: ownA }], f: state({ nonce, rewardVaults: [key()] }) }] })
    })(),
    args: { mints: [mint, mint2], own: [ownA] },
    at: 3,
    // Only v5 has a second reward: on v3, an owner's account after the token program does not let any account follow.
    bad: [['a second reward, then any account', (k) => { k.splice(10, 0, { pubkey: R.ata(owner, mint2), isSigner: false, isWritable: true }, { pubkey: other, isSigner: false, isWritable: true }) }]],
    pinned: { 2: [0, 1, 2, 3, 4, 'accounts', 'data'], 3: [0, 2, 3, 4, 6, 8, 9, 10, 'accounts', 'data'] },
  },
  {
    name: 'Raydium pool withdrawal',
    ixs: (() => {
      const gone = Object.values(R.RAYDIUM_FARMS_GONE).find((f) => f.pool)
      const market = key(), marketProgram = new PublicKey(R.PROGRAM.serum)
      return R.raydiumAmmInstructions({ owner, pool: new PublicKey(gone.pool), lp: 5n, minBase: 1n, minQuote: 1n, have: new Set(),
        a: state({ baseMint: mint, quoteMint: mint2, lpMint: mint3, market, marketProgram }),
        m: state({ nonce: BigInt(validBump((n) => R.serumVaultSigner(market, BigInt(n), marketProgram))) }) })
    })(),
    args: { mints: [mint, mint2, mint3] },
    at: 2,
    bad: [['an unlisted pool', (k) => { k[1].pubkey = other; k[8].pubkey = other; k[9].pubkey = other }]],
    pinned: { 2: [0, 1, 2, 8, 9, 15, 16, 17, 18, 'accounts', 'data'] },
  },
  {
    name: 'swap pool withdrawal',
    ixs: (() => {
      const pool = key()
      return R.tokenSwapInstructions({ owner, items: [{ pool, program: R.PROGRAM.tokenSwap, source: ownA, lp: 5n, minA: 1n, minB: 1n,
        p: state({ mintA: mint, mintB: mint2, feeAccount: ownB, bump: validBump((n) => R.orcaV1Authority(pool, n, R.PROGRAM.tokenSwap)) }) }] })
    })(),
    args: { mints: [mint, mint2], own: [ownA], fees: [ownB] },
    pinned: { 2: [2, 4, 7, 8, 9, 10, 'accounts', 'data'] },
  },
  {
    name: 'Aldrin farm end and pool redeem',
    ixs: R.aldrinInstructions({ owner, a: { pool: key(), p: state({ lpMint: mint, baseMint: mint2, quoteMint: mint3, feeBase: ownA, feeQuote: ownB }), tickets: [state()], lp: 5n, minBase: 1n, minQuote: 1n } }),
    args: { mints: [mint, mint2, mint3], fees: [ownA, ownB] },
    pinned: { 3: [6, 7, 8, 'accounts', 'data'], 4: [5, 6, 7, 8, 9, 10, 11, 12, 'accounts', 'data'] },
  },
  {
    name: 'Audaces withdrawal and close',
    ixs: (() => {
      const market = key()
      return R.audacesInstructions({ owner, items: [{ account: ownA, market, amount: 5n, close: true,
        m: state({ bump: validBump((n) => PublicKey.createProgramAddressSync([market.toBuffer(), Uint8Array.of(n)], new PublicKey(R.PROGRAM.audaces))) }) }] })
    })(),
    args: { own: [ownA] },
    pinned: { 1: [0, 4, 5, 6, 'accounts', 'data'], 2: [0, 1, 2, 'accounts', 'data'] },
  },
  {
    name: 'Sendit lending withdrawal',
    ixs: R.senditInstructions({ owner, items: [{ lender: ownA, source: ownB, reserve: key(), authority: key(), amount: 5n, incentiveProgram: R.PROGRAM.token,
      r: state({ mint: WSOL, incentiveMint: mint2 }) }] }),
    args: { mints: [mint2], own: [ownA, ownB] },
    at: 3,
    bad: [['another incentive token program', (k) => { k[14].pubkey = other; k[11].pubkey = R.ataOf(owner, k[12].pubkey, other) }]],
    pinned: { 2: ['accounts', 'data'], 3: [0, 1, 8, 9, 11, 12, 13, 14, 15, 'accounts', 'data'] },
  },
  {
    name: 'Larix staked, collateral and receipt withdrawal',
    ixs: R.larixInstructions({ owner, units: [{ reserve: key(), r: state({ mint, receiptMint: mint2 }), staked: [{ account: ownA, amount: 5n }], collateral: [{ account: ownB, amount: 5n }],
      held: [{ account: ownC, amount: 5n }] }] }),
    args: { mints: [mint, mint2], own: [ownA, ownB, ownC] },
    pinned: { 2: ['accounts', 'data'], 3: [1, 2, 4, 5, 6, 7, 8, 'accounts', 'data'], 4: [1, 3, 4, 5, 6, 7, 'accounts', 'data'], 5: [0, 4, 5, 6, 7, 8, 'accounts', 'data'], 6: ['accounts', 'data'], 7: [0, 4, 5, 6, 7, 8, 'accounts', 'data'] },
  },
  {
    name: '01 Exchange USDC redeem',
    ixs: R.zoInstructions({ owner, control: key() }),
    pinned: { 1: [0, 1, 2, 3, 4, 6, 7, 8, 9, 'accounts', 'data'] },
  },
  {
    name: 'RateX claim and PT burn',
    ixs: R.ratexInstructions({ owner, items: [{ kind: 'claim', record: ownA, mint, program: R.PROGRAM.token },
      { kind: 'burn', rate: key(), account: ownB, mint: mint2, program: R.PROGRAM.token2022, ptMint: key(), ptProgram: R.PROGRAM.token, amount: 5n }] }),
    args: { mints: [mint, mint2], own: [ownA, ownB] },
    bad: [['another token program', (k) => { k[5].pubkey = other; k[2].pubkey = R.ataOf(owner, k[4].pubkey, other); k[3].pubkey = R.ataOf(R.RATEX.authority, k[4].pubkey, other) }]],
    pinned: { 0: [0, 1, 2, 3, 4, 5, 6, 'accounts', 'data'], 1: [0, 2, 3, 4, 6, 7, 8, 9, 'accounts', 'data'] },
  },
  {
    name: 'Sandglass unstake, redeem, withdrawal and close',
    ixs: R.sandglassInstructions({ owner, close: true, it: { record: ownA, market: key(), pt: 5n, yt: 5n, lp: 5n, m: state({ sy: mint, pt: mint2, yt: mint3, lp: mint4 }) } }),
    args: { mints: [mint, mint2, mint3, mint4], own: [ownA] },
    pinned: { 4: [2, 3, 6, 7, 'accounts', 'data'], 5: [2, 3, 6, 7, 'accounts', 'data'], 6: [6, 7, 8, 10, 11, 'accounts', 'data'], 7: [2, 3, 6, 7, 'accounts', 'data'], 8: [2, 10, 11, 12, 13, 15, 16, 'accounts', 'data'], 9: [1, 2, 'accounts', 'data'] },
  },
  {
    name: 'Amulet ticket claim',
    ixs: R.amuletInstructions({ owner, items: [{ ticket: ownA }] }),
    args: { own: [ownA] },
    pinned: { 0: [0, 1, 2, 3, 4, 5, 'accounts', 'data'] },
  },
  {
    name: 'Bonfida vesting unlock',
    ixs: (() => {
      let seeds, vesting
      for (;;) { seeds = web3.Keypair.generate().publicKey.toBytes(); try { vesting = PublicKey.createProgramAddressSync([seeds], new PublicKey(R.PROGRAM.bonfidaVesting)); break } catch (e) {} }
      return R.vestingInstructions({ items: [{ vesting, vestingToken: key(), destination: ownA, seeds }] })
    })(),
    args: { own: [ownA] },
    bad: [['another vesting instruction', (k, d) => { d[0] ^= 1 }], ['a shorter seed', (k, d) => {
      let seeds
      for (;;) { seeds = web3.Keypair.generate().publicKey.toBytes().subarray(0, 31); try { k[2].pubkey = PublicKey.createProgramAddressSync([seeds], new PublicKey(R.PROGRAM.bonfidaVesting)); break } catch (e) {} }
      return { data: Buffer.concat([d.subarray(0, 1), seeds]) }
    }]],
    pinned: { 0: [0, 1, 2, 4, 'accounts', 'data'] },
  },
  {
    name: 'Candy Machine rent withdrawal',
    ixs: R.candyInstructions({ owner, items: [{ c: R.CANDY.find((c) => c.collection), machine: ownA, collection: R.candyCollection(ownA) }, { c: R.CANDY.find((c) => !c.collection), machine: ownB }] }),
    args: { own: [ownA, ownB] },
    pinned: { 0: [0, 1, 2, 'accounts', 'data'], 1: [0, 1, 'accounts', 'data'] },
  },
  {
    name: 'Meteora DLMM position close',
    ixs: R.dlmmCloseInstructions({ owner, items: [{ position: ownA }] }),
    args: { own: [ownA] },
    pinned: { 0: [0, 1, 2, 3, 4, 'accounts', 'data'] },
  },
  {
    name: 'Meteora DAMM v2 position close',
    ixs: R.dammCloseInstructions({ owner, items: [{ position: ownA, pool: key(), nft: ownB, mint: ownC }] }),
    args: { own: [ownA, ownB, ownC] },
    pinned: { 0: [0, 1, 3, 4, 5, 6, 7, 8, 9, 'accounts', 'data'] },
  },
  {
    name: 'Orca position close',
    ixs: R.orcaCloseInstructions({ owner, items: [{ position: ownA, mint: key(), nft: ownB, tokenProgram: R.PROGRAM.token }, { position: ownC, mint: key(), nft: ownD, tokenProgram: R.PROGRAM.token2022 }] }),
    args: { own: [ownA, ownB, ownC, ownD] },
    pinned: { 0: [0, 1, 2, 4, 5, 6, 'accounts', 'data'], 1: [0, 1, 2, 4, 5, 6, 'accounts', 'data'] },
  },
  {
    name: 'Raydium CLMM position close',
    ixs: R.raydiumCloseInstructions({ owner, items: [{ position: ownA, mint: key(), nft: ownB, tokenProgram: R.PROGRAM.token }] }),
    args: { own: [ownA, ownB] },
    pinned: { 0: [0, 2, 3, 4, 5, 'accounts', 'data'] },
  },
  {
    name: 'Realms proposal deposit refund',
    ixs: (() => {
      const proposal = key()
      return R.realmsRefundInstructions({ owner, items: [{ program: R.PROGRAM.governance, proposal, deposit: R.proposalDeposit(R.PROGRAM.governance, proposal, owner) }] })
    })(),
    pinned: { 0: [0, 1, 2, 'accounts', 'data'] },
  },
  {
    name: 'Kamino farm account close',
    ixs: R.kaminoCloseInstructions({ owner, items: [{ state: ownA, farm: key() }] }),
    args: { own: [ownA] },
    pinned: { 0: [0, 1, 3, 4, 'accounts', 'data'] },
  },
  {
    name: 'Magic Eden Launchpad end and order rent',
    ixs: R.meLaunchInstructions({ owner, items: [{ machine: ownA, order: ownB, end: 5n, collection: ownC }] }),
    args: { own: [ownA, ownB, ownC] },
    pinned: { 0: [0, 1, 2, 3, 'accounts', 'data'], 1: [0, 1, 2, 'accounts', 'data'] },
  },
  {
    name: 'Hyperspace escrow withdrawal',
    ixs: R.hyperspaceInstructions({ owner, lamports: 5n }),
    bad: [['another bump', (k, d) => { d[8] ^= 1 }]],
    pinned: { 0: [0, 1, 2, 3, 4, 5, 6, 7, 'accounts', 'data'] },
  },
  {
    name: 'Mango account close',
    ixs: R.mangoCloseInstructions({ owner, items: [{ account: ownA, group: key() }] }),
    args: { own: [ownA] },
    bad: [['a forced close', (k, d) => { d[8] = 1 }]],
    pinned: { 0: [1, 2, 3, 4, 'accounts', 'data'] },
  },
  {
    name: 'Gem Bank withdrawal',
    ixs: R.gemWithdrawInstructions({ owner, items: R.GEM.map((g) => ({ g, vault: key(), bankAccount: key(), mint, amount: 1n })) }),
    pinned: { 0: [2, 6, 7, 9, 10, 11, 12, 13, 'accounts', 'data'], 1: [2, 6, 7, 8, 9, 10, 11, 12, 'accounts', 'data'] },
  },
  {
    name: 'Gem Farm unstake',
    ixs: R.gemUnstakeInstructions({ owner, items: [{ g: gemFarm, farm: degodsFarm, bankAccount: key(), vault: key(), calls: 1 }] }),
    args: { fees: [PublicKey.findProgramAddressSync([Buffer.from('treasury'), degodsFarm.toBuffer()], new PublicKey(gemFarm.farm))[0]] },
    bad: [['a fee account that is not the treasury', to(2, ownA), { fees: [ownA] }]],
    pinned: { 0: [0, 2, 3, 4, 7, 8, 'accounts', 'data'] },
  },
  {
    name: 'Star Atlas SCORE withdrawal',
    ixs: R.scoreInstructions({ owner, items: [{ ship: mint }] }),
    bad: [['another resource mint', (k) => { k[6].pubkey = mint; k[5].pubkey = R.ata(owner, mint) }]],
    pinned: { 0: [0, 1, 5, 6, 8, 10, 'accounts', 'data'], 1: [0, 1, 5, 6, 8, 10, 'accounts', 'data'], 2: [0, 1, 5, 6, 8, 10, 'accounts', 'data'], 3: [0, 1, 4, 6, 7, 8, 11, 12, 14, 15, 'accounts', 'data'] },
  },
  {
    name: 'Meteora DAMM v1 lock fees',
    ixs: (() => {
      const pool = key()
      return R.dammLockFeeInstructions({ owner, items: [{ pool, lpMint: mint3, escrow: R.dammLockEscrow(pool, owner), lpMissing: true, mints: [mint, mint2],
        tokenVaults: [key(), key()], vaults: [key(), key()], vaultLps: [key(), key()], vaultLpMints: [key(), key()], escrowVault: key() }] })
    })(),
    args: { mints: [mint, mint2, mint3] },
    at: 1,
    bad: [['taking some of the fees', (k, d) => { d.writeBigUInt64LE(5n, 8) }]],
    pinned: { 1: [0, 1, 2, 3, 4, 6, 15, 16, 17, 'accounts', 'data'] },
  },
  {
    name: 'Star Atlas ATLAS locker unstake',
    ixs: R.atlasLockerInstructions({ owner }),
    pinned: { 0: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 'accounts', 'data'] },
  },
  {
    name: 'Star Atlas ATLAS locker withdrawal',
    ixs: R.atlasLockerInstructions({ owner, withdraw: true }),
    pinned: { 0: [0, 1, 2, 3, 4, 5, 6, 'accounts', 'data'] },
  },
  {
    name: 'Star Atlas POLIS locker claims and exit',
    ixs: R.polisInstructions({ owner, eras: [3], exit: true }),
    bad: [['a history of no era', (k) => { k[4].pubkey = other; k[5].pubkey = R.polisHistories(R.polisAccounts(owner).lock, 0)[1] }]],
    pinned: { 0: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 'accounts', 'data'], 1: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 'accounts', 'data'] },
  },
  {
    name: 'Tribeca lock exit',
    ixs: (() => {
      const locker = key()
      return R.tribecaExitInstructions({ owner, items: [{ locker, escrow: R.tribecaEscrow(locker, owner), tokens: key(), mint }] })
    })(),
    args: { mints: [mint] },
    pinned: { 0: [0, 1, 2, 4, 5, 6, 'accounts', 'data'] },
  },
  {
    name: 'Clockwork thread delete',
    ixs: R.clockworkDeleteInstructions({ owner, items: [{ thread: ownA }] }),
    args: { own: [ownA] },
    pinned: { 0: [0, 1, 2, 'accounts', 'data'] },
  },
  {
    name: 'Aurory unstake',
    ixs: R.auryUnstakeInstructions({ owner, items: [{ account: ownA, amount: 5n }] }),
    args: { own: [ownA] },
    bad: [['another nonce', (k, d) => { d[8] ^= 1 }]],
    pinned: { 0: [0, 1, 2, 3, 4, 5, 6, 'accounts', 'data'] },
  },
  {
    name: 'Drift v1 settle and claim',
    ixs: R.driftV1Instructions({ owner, positions: key(), settle: true }),
    pinned: { 1: [2, 3, 'data'], 2: [2, 3, 4, 6, 'data'] },
  },
  {
    name: 'Hedge stability pool claim and close',
    ixs: R.hedgeInstructions({ owner, items: [{ position: key(), types: [0, 1] }] }),
    pinned: { 0: [0, 1, 6, 7, 'data'], 1: [0, 1, 6, 7, 'data'], 2: [0, 'data'] },
  },
  {
    name: 'Serum order cancel, event processing and settle',
    ixs: (() => {
      const market = key()
      return R.serumSettleInstructions({ owner, items: [{ openOrders: ownA, market, settle: true, cancels: [{ side: 0, id: new Uint8Array(16) }], consume: true,
        marketState: state({ baseMint: mint, quoteMint: mint2, nonce: BigInt(validBump((n) => R.serumVaultSigner(market, BigInt(n)))) }) }] })
    })(),
    args: { mints: [mint, mint2], own: [ownA] },
    pinned: { 2: [4, 'accounts', 'data'], 3: [0, 3, 4, 'accounts', 'data'], 4: [2, 5, 6, 9, 'data'] },
  },
  {
    name: 'Serum v2 settle',
    ixs: (() => {
      const market = key()
      return R.serumSettleInstructions({ owner, items: [{ openOrders: ownA, market, settle: true, program: R.PROGRAM.serumV2,
        marketState: state({ baseMint: mint, quoteMint: mint2, nonce: BigInt(validBump((n) => R.serumVaultSigner(market, BigInt(n), R.PROGRAM.serumV2))) }) }] })
    })(),
    args: { mints: [mint, mint2] },
    pinned: { 2: [2, 5, 6, 'accounts', 'data'] },
  },
  {
    name: 'Friktion pending withdrawal and deposit claims',
    ixs: R.friktionInstructions({ owner, volt: key(), v: state({ vaultMint: mint2, depositMint: mint, round: 3n }), claimWithdrawalRound: 1n, claimDepositRound: 2n }),
    args: { mints: [mint, mint2] },
    pinned: { 2: [0, 5, 'data'], 3: [0, 4, 'data'] },
  },
  {
    name: 'Katana record close',
    ixs: R.katanaInstructions({ owner, k: { vault: katanaVault, v: state({ shareMint: mint, underlyingMint: mint2 }), priceAccount: R.KATANA_VAULTS[katanaVault], close: true } }),
    bad: [['an unlisted vault', (k) => { k[1].pubkey = other; k[0].pubkey = R.katanaRecord(owner, other)[0] }]],
    pinned: { 0: [0, 1, 2, 'data'] },
  },
  {
    name: 'Jet v2 position refresh',
    ixs: R.jetV2Instructions({ owner, margin: R.jetMarginOf(owner), pools: [{ pool: key(), p: state({ tokenMint: mint }) }], refresh: true }),
    args: { mints: [mint] },
    at: 1,
    bad: [['of a margin account of someone else', to(0)], ['another inner instruction', (k, d) => { d[12] ^= 1 }],
      ['a longer inner instruction', (k, d) => ({ data: Buffer.concat([d.subarray(0, 8), Buffer.from([9, 0, 0, 0]), d.subarray(12), Buffer.from([0])]) })]],
  },
  {
    name: 'RateX PT burn',
    ixs: R.ratexInstructions({ owner, items: [{ kind: 'burn', rate: key(), account: ownB, mint: mint2, program: R.PROGRAM.token2022, ptMint: key(), ptProgram: R.PROGRAM.token, amount: 5n }] }),
    args: { mints: [mint2], own: [ownB] },
    bad: [['another token program', (k) => { k[8].pubkey = other; k[3].pubkey = R.ataOf(owner, k[6].pubkey, other); k[4].pubkey = R.ataOf(R.RATEX.authority, k[6].pubkey, other) }]],
  },
  {
    name: 'MeanFi treasury withdrawal',
    ixs: R.meanfiInstructions({ owner, items: [{ treasury: ownA, mint, amount: 5n }] }),
    args: { mints: [mint], own: [ownA] },
    pinned: { 0: [0, 1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12, 'accounts', 'data'] },
  },
  {
    name: 'Meteora DAMM v1 lock fees, LP account held',
    ixs: (() => {
      const pool = key()
      return R.dammLockFeeInstructions({ owner, items: [{ pool, lpMint: mint3, escrow: R.dammLockEscrow(pool, owner), mints: [mint, mint2],
        tokenVaults: [key(), key()], vaults: [key(), key()], vaultLps: [key(), key()], vaultLpMints: [key(), key()], escrowVault: key() }] })
    })(),
    args: { mints: [mint, mint2] },
    pinned: { 0: [0, 1, 2, 3, 4, 6, 15, 16, 17, 'accounts', 'data'] },
  },
  {
    name: 'Zebec vault withdrawals',
    ixs: R.zebecWithdrawInstructions({ owner, items: [{ amount: 5n }, { mint, amount: 5n }] }),
    at: 1,
    bad: [['from the vault of someone else', (k) => { k[0].pubkey = other; k[9].pubkey = R.ata(other, k[7].pubkey) }]],
    pinned: { 0: [0, 1, 2, 3, 'accounts', 'data'], 1: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 'accounts', 'data'] },
  },
  {
    name: 'Strata reserve withdrawals',
    ixs: R.strataReservesInstructions({ owner, items: [{ bonding: ownA, b: state({ baseMint: mint }), amount: 5n }, { bonding: ownB, b: state({ baseMint: new PublicKey(R.STRATA.sol) }), amount: 5n }] }),
    args: { mints: [mint], own: [ownA, ownB] },
    pinned: { 1: [0, 1, 4, 5, 'accounts', 'data'], 2: [0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 'accounts', 'data'] },
  },
  {
    name: 'stake pool update',
    ixs: R.lstUpdateInstructions({ l: R.LST_POOLS[0], validators: [{ vote: key(), suffix: 0, transientSuffix: 0 }], finish: true }),
    bad: [['two accounts fewer', (k) => ({ keys: k.slice(0, -2) })]],
    pinned: { 0: [0, 1, 2, 3, 4, 5, 6, 'accounts', 'data'], 1: [0, 1, 2, 3, 4, 5, 6, 'accounts', 'data'], 2: [0, 1, 'accounts', 'data'] },
  },
  {
    name: 'Meteora launch curve creator fees, coin in the older token program',
    ixs: R.dbcFeeInstructions({ owner, items: [{ partner: false, curve: key(), config: key(), baseMint: mint, baseProgram: R.PROGRAM.token, baseVault: key(), quoteMint: mint2, quoteProgram: R.PROGRAM.token, quoteVault: key() }] }),
    args: { mints: [mint, mint2] },
    bad: [['another coin token program', (k) => { k[9].pubkey = other; k[2].pubkey = R.ataOf(owner, k[6].pubkey, other) }]],
  },
]

for (const c of CASES) {
  const at = c.at || 0
  const ok = refusal(c.ixs, c.args)
  check(`${ c.name }: the real one passes`, !ok, ok || '')
  for (const [label, f, args] of c.bad || []) {
    const why = refusal(c.ixs.map((ix, n) => (n === at ? edit(ix, f) : ix)), args || c.args)
    check(`${ c.name }: ${ label } is refused`, !!why)
  }
  if (c.notOwn) check(`${ c.name }: an account not read as the owner's is refused`, !!refusal(c.ixs, { ...c.args, own: [] }))
  if (c.notFee) check(`${ c.name }: a fee account not read on chain is refused`, !!refusal(c.ixs, { ...c.args, fees: [] }))
  for (const [n, accounts] of Object.entries(c.pinned || {})) {
    const ix = c.ixs[n]
    const refused = (f) => !!refusal(c.ixs.map((x, i) => (i === Number(n) ? edit(x, f) : x)), c.args)
    const keys = accounts.filter((a) => typeof a === 'number')
    const loose = keys.filter((a) => !refused(to(a)))
    if (keys.length) check(`${ c.name }: instruction ${ n }, account ${ keys.join(', ') } changed is refused`, !loose.length, loose.length ? `not ${ loose.join(', ') }` : '')
    const unsignedOk = ix.keys.map((m, a) => a).filter((a) => ix.keys[a].isSigner && !((c.signerFree || {})[n] || []).includes(a) && !refused(unsigned(a)))
    check(`${ c.name }: instruction ${ n }, unsigned is refused`, !unsignedOk.length, unsignedOk.length ? `not ${ unsignedOk.join(', ') }` : '')
    check(`${ c.name }: instruction ${ n }, one the page never builds is refused`, refused((k, d) => { d.fill(0xff, 0, Math.min(8, d.length)) }))
    const longer = (keys, data) => !!refusal(c.ixs.map((x, i) => (i === Number(n) ? new TransactionInstruction({ programId: x.programId, keys, data }) : x)), c.args)
    // Both kinds of extra account: one more signer can trip a signer check first.
    const extras = [{ pubkey: other, isSigner: false, isWritable: true }, { pubkey: owner, isSigner: true, isWritable: true }]
    if (accounts.includes('accounts')) check(`${ c.name }: instruction ${ n }, with one more account is refused`, extras.every((extra) => longer([...ix.keys, extra], ix.data)))
    if (accounts.includes('data')) check(`${ c.name }: instruction ${ n }, with one more byte of data is refused`, longer(ix.keys, Buffer.concat([ix.data, Buffer.from([0])])))
  }
  // Each account and mint the planner passes as read on chain is one the check relies on.
  for (const list of ['mints', 'own', 'fees']) {
    ((c.args || {})[list] || []).forEach((x, i) => check(`${ c.name }: without ${ list }[${ i }] read on chain, it is refused`, !!refusal(c.ixs, { ...c.args, [list]: c.args[list].filter((y, j) => j !== i) })))
  }
}
for (const [label, ix] of [
  ['a SOL transfer to someone else', web3.SystemProgram.transfer({ fromPubkey: owner, toPubkey: other, lamports: 1 })],
  ['a program the page never uses', new TransactionInstruction({ programId: key(), keys: [{ pubkey: owner, isSigner: true, isWritable: true }], data: Buffer.alloc(0) })],
]) check(`${ label } is refused`, !!refusal([ix], {}))

// makeRpc against stub answers: `relay` lists what the relay answers, call by call (the last one repeats; 'net' is a
// network error, 'err' a JSON-RPC error); the public node always answers.
const stub = (relay, log) => {
  let n = 0
  return R.makeRpc({ relay: 'relay', fallback: 'public', fetchFn: async (url, opt) => {
    log.push(url)
    const ok = (result) => ({ ok: true, status: 200, json: async () => ({ result }) })
    if (url === 'public') {
      const body = JSON.parse(opt.body)
      return ok(body.method === 'getMultipleAccounts' ? { value: body.params[0].map(() => null) } : 'p')
    }
    const a = relay[Math.min(n++, relay.length - 1)]
    if (a === 'net') throw new Error('network')
    if (a === 'err') return { ok: true, status: 200, json: async () => ({ error: { message: 'simulation failed' } }) }
    return a === 200 ? ok('r') : { ok: false, status: a, json: async () => ({}) }
  } })
}

;(async () => {
  for (const [name, relay, calls, want, wantCalls] of [
    ['one 429, then the relay is fine', [429, 200], 3, 'rrr'],
    ['two 429s: this call public, the next back on the relay', [429, 429, 200], 2, 'pr'],
    ['a network error once', ['net', 200], 2, 'rr'],
    ['a busy node (503) once: the relay stays', [503, 200], 2, 'rr'],
    ['a refused method (400): that call public, the relay stays', [400, 200], 2, 'pr'],
    ['no relay (404): public for the visit', [404], 3, 'ppp', 'relay,public,public,public'],
    ['no relay on the site host (405): public for the visit', [405], 3, 'ppp', 'relay,public,public,public'],
  ]) {
    const log = []
    const rpc = stub(relay, log)
    const got = []
    for (let i = 0; i < calls; i++) got.push(await rpc('getSlot', []))
    check(`relay: ${ name }`, got.join('') === want && (!wantCalls || log.join(',') === wantCalls), `answers ${ got.join('') }, calls ${ log.join(',') }`)
  }
  for (const [method, status] of [['getSignaturesForAddress', 429], ['getTransaction', 503], ['getProgramAccounts', 400], ['getTokenAccountsByOwner', 404]]) {
    const log = []
    let err = null
    try { await stub([status], log)(method, ['x']) } catch (e) { err = e }
    check(`relay: ${ method } after a ${ status } never goes public, and is a lookup error`, !!err && !!err.rpcError && !log.includes('public'), `calls ${ log.join(',') }`)
  }
  const log = []
  const keys = Array.from({ length: 100 }, () => key().toBase58())
  const read = await stub([503], log)('getMultipleAccounts', [keys, { encoding: 'base64' }])
  check('relay: a 100-account read with the relay at 503 tries it twice, then reads 10 at a time', log.filter((x) => x === 'relay').length === 2 && log.filter((x) => x === 'public').length === 10 && read.value.length === 100, `${ log.length } calls`)
  const groups = []
  const all = await R.readAccounts(R.makeRpc({ relay: 'relay', fallback: 'public', fetchFn: async (url, opt) => {
    const n = JSON.parse(opt.body).params[0].length
    groups.push(n)
    return { ok: true, status: 200, json: async () => ({ result: { value: Array(n).fill(null) } }) }
  } }), Array.from({ length: 101 }, () => key().toBase58()))
  check('readAccounts: 101 accounts go to the relay as 100, then 1', groups.join(',') === '100,1' && all.length === 101, groups.join(','))
  const smallLog = []
  const small = await stub([404], smallLog)('getMultipleAccounts', [Array.from({ length: 11 }, () => key().toBase58()), { encoding: 'base64' }])
  check('public node: an 11-account read goes as 10, then 1', smallLog.filter((x) => x === 'public').length === 2 && small.value.length === 11, `${ smallLog.length } calls`)
  let lookupErr = null
  try { await stub([503, 'err'], [])('getProgramAccounts', ['x']) } catch (e) { lookupErr = e }
  check('relay: a lookup refused on its retry, after a 503, is still a lookup error', !!lookupErr && !!lookupErr.rpcError)
  const errLog = []
  let rpcErr = null
  try { await stub(['err'], errLog)('simulateTransaction', ['x']) } catch (e) { rpcErr = e }
  check('relay: an error in its answer is the answer, not tried again or elsewhere', !!rpcErr && errLog.join(',') === 'relay', `calls ${ errLog.join(',') }`)
  let err = null
  const refused = R.makeRpc({ relay: null, fallback: 'public', fetchFn: async () => ({ ok: false, status: 403, json: async () => ({ message: 'Request blocked' }) }) })
  try { await refused('getSlot', []) } catch (e) { err = e }
  check('public node: a refusal without an error in it is an error, not an empty answer', !!err)
  err = null
  const page = R.makeRpc({ relay: null, fallback: 'public', fetchFn: async () => ({ ok: false, status: 403, json: async () => { throw new SyntaxError('Unexpected token <') } }) })
  try { await page('sendTransaction', ['x']) } catch (e) { err = e }
  check('public node: a refusal as a web page is a refusal, not a send that may have gone', !!err && !!err.rpcError, err && err.message)
  // A send the relay may have passed on and the public node then refuses may still land: its error has no rpcError, which
  // sendSigned reads as "not known" and leaves to confirm().
  // The relay's answers, call by call (the last one repeats).
  for (const [answers, refused] of [[['net'], false], [[502], false], [[400], true], [[429], true], [['net', 429], false]]) {
    err = null
    let n = 0
    const send = R.makeRpc({ relay: 'relay', fallback: 'public', fetchFn: async (url) => {
      const answer = url === 'relay' ? answers[Math.min(n++, answers.length - 1)] : 403
      if (answer === 'net') throw new Error('network')
      return { ok: false, status: answer, json: async () => ({}) }
    } })
    try { await send('sendTransaction', ['x']) } catch (e) { err = e }
    const after = answers.map((a) => a === 'net' ? 'no answer' : 'a ' + a).join(' then ')
    check(`relay: a send after ${ after }, refused by the public node, is ${ refused ? 'a refusal' : 'not a refusal' }`, !!err && !!err.rpcError === refused)
  }
  // The same for the relay's own retry: refused there after no answer or a 5xx, it may still land.
  for (const [relay, refused] of [[[503, 'err'], false], [['net', 'err'], false], [['err'], true]]) {
    err = null
    try { await stub(relay, [])('sendTransaction', ['x']) } catch (e) { err = e }
    const when = relay.length > 1 ? `on its retry, after ${ relay[0] === 'net' ? 'no answer' : 'a ' + relay[0] }` : 'on the first try'
    check(`relay: a send it refuses ${ when }, is ${ refused ? 'a refusal' : 'not a refusal' }`, !!err && !!err.rpcError === refused)
  }
  const realTimeout = global.setTimeout
  for (const status of [503, 429]) {
    const waits = []
    global.setTimeout = (f, ms) => { waits.push(ms); return realTimeout(f, 0) }
    const busy = R.makeRpc({ relay: null, fallback: 'public', fetchFn: async () => ({ ok: false, status, json: async () => ({}) }) })
    err = null
    try { await busy('getSlot', []) } catch (e) { err = e }
    global.setTimeout = realTimeout
    check(`public node: a ${ status } on every try waits between tries, not after the last`, !!err && waits.join(',') === '1200,2400,3600', `waits ${ waits.join(',') }`)
  }
  // With no relay, the same for the public node's own retry: refused there after no answer or a 5xx, a send may still land.
  global.setTimeout = (f) => realTimeout(f, 0)
  for (const [answers, refused] of [[['err'], true], [[503, 'err'], false], [['net', 'err'], false], [[429, 'err'], true]]) {
    err = null
    let n = 0
    const send = R.makeRpc({ relay: null, fallback: 'public', fetchFn: async () => {
      const a = answers[Math.min(n++, answers.length - 1)]
      if (a === 'net') throw new Error('network')
      if (a === 'err') return { ok: true, status: 200, json: async () => ({ error: { message: 'Blockhash not found' } }) }
      return { ok: false, status: a, json: async () => ({}) }
    } })
    try { await send('sendTransaction', ['x']) } catch (e) { err = e }
    const when = answers.length > 1 ? `on its retry, after ${ answers[0] === 'net' ? 'no answer' : 'a ' + answers[0] }` : 'on the first try'
    check(`public node: a send it refuses ${ when }, is ${ refused ? 'a refusal' : 'not a refusal' }`, !!err && !!err.rpcError === refused)
  }
  global.setTimeout = realTimeout

  // sendSigned: a refusal is believed only once the network has been asked about the signature, and an answer that says
  // nothing about the send (no rpcError) leaves it to confirm().
  const payer = Keypair.generate()
  const tx = new VersionedTransaction(new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: key().toBase58(),
    instructions: [web3.SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: other, lamports: 1 })] }).compileToV0Message())
  tx.sign([payer])
  const signed = tx.serialize()
  const signature = R.signatureOf(signed)
  for (const [name, error, status, want] of [
    ['an answer that says nothing about it', new Error('network'), null, 'sent'],
    ['a refusal, then the network has it', Object.assign(new Error('refused'), { rpcError: true }), { slot: 1 }, 'sent'],
    ['a refusal, and the network has not seen it', Object.assign(new Error('refused'), { rpcError: true }), null, 'final'],
    ['"already processed"', Object.assign(new Error('This transaction has already been processed'), { rpcError: true }), null, 'sent'],
    ['an answer naming another signature (its own is the one to wait for)', null, null, 'sent'],
  ]) {
    const rpc = async (method) => {
      if (method === 'sendTransaction' && error) throw error
      if (method === 'sendTransaction') return 'NotTheRealSignature'
      return { value: [status] }
    }
    let got
    try { got = (await R.sendSigned(rpc, signed)) === signature ? 'sent' : 'other' } catch (e) { got = e.final ? 'final' : 'error' }
    check(`sendSigned: ${ name } is ${ want === 'sent' ? 'taken as sent' : 'a failure' }`, got === want, got)
  }

  // confirm: only the network saying the step failed, or its blockhash past with no trace of it, is a failure. A node that
  // is behind gets a few more looks, and one that keeps failing leaves it unknown, never failed.
  for (const [name, statuses, want] of [
    ['confirmed', [{ confirmationStatus: 'confirmed' }], 'landed'],
    ['failed on chain', [{ err: { InstructionError: [0, { Custom: 1 }] }, confirmationStatus: 'confirmed' }], 'final'],
    ['never seen, past its blockhash', [null], 'final'],
    ['not seen at first past its blockhash, then confirmed', [null, null, { confirmationStatus: 'confirmed' }], 'landed'],
    ['no answer from the node', ['down'], 'uncertain'],
  ]) {
    let n = 0
    let calls = 0
    const rpc = async (method) => {
      // A confirm() that never stops ends as an error here, not a hang.
      if (++calls > 50) throw new Error('still waiting')
      const st = statuses[Math.min(n, statuses.length - 1)]
      if (st === 'down') throw new Error('network')
      if (method === 'getBlockHeight') return 200
      n++
      return { value: [st] }
    }
    let got
    try { await R.confirm(rpc, signature, 100, { pause: 0, maxErrors: 3 }); got = 'landed' } catch (e) { got = e.final ? 'final' : e.uncertain ? 'uncertain' : 'error' }
    check(`confirm: ${ name } is ${ { landed: 'taken as landed', final: 'a failure', uncertain: 'left unknown' }[want] }`, got === want, got)
  }

  // CLAUDE.md, "Before going live": browsers keep recover.js by this name, so it changes with the file.
  if (!process.env.RECOVER) {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(`${ __dirname }/../v2/recover.js`)).digest('hex').slice(0, 8)
    check('app.js loads recover.js by its hash', fs.readFileSync(`${ __dirname }/../v2/app.js`, 'utf8').includes(`recover.js?v=${ hash }`), hash)
  }

  console.log(failed ? `${ failed } FAILED` : 'all passed')
  process.exitCode = failed ? 1 : 0
})()
