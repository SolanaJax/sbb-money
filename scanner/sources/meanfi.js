// MeanFi (Mean Finance), a 2022 Solana app for payment streams and vesting paid out of a shared pot (a "treasury").
// Its app is gone (app.meanfi.com now opens Kamino), but its streaming program still runs. A stream's receiver can
// still take what the stream has paid them so far (Withdraw), and a treasury's owner can still take back what is not
// promised to any stream (TreasuryWithdraw). Both come out of the treasury's own token account, so a treasury that
// holds less than it owes is counted in part.
const { PublicKey } = require('@solana/web3.js')
const { programAccounts, accountsMany, lastActivity, pk, u64 } = require('../lib/rpc')
const { prices, decimals, symbols } = require('../lib/prices')
const { isWallet, row } = require('../lib/rows')

const PROGRAM = 'MSPCUMbLfy2MeT6geLMMzrUkv1Tx88XRApaVRdyxTuu'
const TOKEN_PROGRAMS = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'].map((p) => new PublicKey(p))
const ATA_PROGRAM = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const NONE = '11111111111111111111111111111111'
// MeanFi keeps 0.25% of each withdrawal (unless the treasury pays it for a stream's receiver).
const FEE = 0.9975
const CLIFF_PERCENT = 1000000n
const IDLE_DAYS = 365

const ata = (owner, mint, program) => PublicKey.findProgramAddressSync([new PublicKey(owner).toBuffer(), program.toBuffer(), new PublicKey(mint).toBuffer()], ATA_PROGRAM)[0].toBase58()
const max = (a, b) => (a > b ? a : b)
const min = (a, b) => (a < b ? a : b)

// What a stream's receiver can withdraw now, as MeanFi's own package works it out (getStreamWithdrawableAmount).
const withdrawable = (s, now) => {
  const remaining = max(0n, s.assigned - s.withdrawn)
  if (remaining === 0n) return 0n
  const start = s.startSeconds > 0n ? s.startSeconds : s.startUtc > 9999999999n ? s.startUtc / 1000n : s.startUtc
  if (start > now) return 0n
  if (s.stoppedAt > 0n && s.stoppedAt > s.resumedAt) return max(0n, s.stopSnapshot)
  const cliff = s.cliffPercent > 0n ? s.cliffPercent * s.assigned / CLIFF_PERCENT : s.cliffAmount
  const streamable = s.assigned - cliff
  const seconds = max(0n, now - start - s.pausedSeconds)
  const running = s.rate > 0n && s.interval > 0n
  const streamed = !running ? 0n : seconds > streamable * s.interval / s.rate ? streamable : s.rate * seconds / s.interval
  // Paid out in full (the stream ran out): all that is left is the receiver's.
  if (s.assigned <= cliff + streamed) return remaining
  return running ? min(remaining, max(cliff + streamed, s.withdrawn) - s.withdrawn) : 0n
}

const scan = async (log) => {
  const now = BigInt(Math.floor(Date.now() / 1000))
  // Treasury (300 bytes): treasurer 51..83, mint 83..115, labels (Vec<String>) from 147, then u64s: last known balance,
  // its slot and time, allocation assigned (+24).
  const treasuries = new Map((await programAccounts(PROGRAM, [{ dataSize: 300 }], { offset: 0, length: 300 })).map(({ pubkey, data: d }) => {
    let o = 151
    for (let i = 0, n = d.readUInt32LE(147); i < n; i++) o += 4 + d.readUInt32LE(o)
    return [pubkey, { treasurer: pk(d, 51), mint: pk(d, 83), assigned: u64(d, o + 24), owed: 0n }]
  }))
  // Stream (500 bytes): rate 74, interval 82, start 90, cliff amount 98, cliff percent 106, receiver 114..146, treasury
  // 178..210, allocation assigned 210, withdrawn 226, paused snapshot 258, paused at 274, resumed at 298, seconds paused
  // 306, fee paid by the treasurer 322, start in seconds 323.
  const streams = (await programAccounts(PROGRAM, [{ dataSize: 500 }], { offset: 74, length: 257 })).map(({ pubkey, data: d }) => ({
    pubkey, rate: u64(d, 0), interval: u64(d, 8), startUtc: u64(d, 16), cliffAmount: u64(d, 24), cliffPercent: u64(d, 32), receiver: pk(d, 40), treasury: pk(d, 104),
    assigned: u64(d, 136), withdrawn: u64(d, 152), stopSnapshot: u64(d, 184), stoppedAt: u64(d, 200), resumedAt: u64(d, 224), pausedSeconds: u64(d, 232),
    feeByTreasurer: d[248] === 1, startSeconds: u64(d, 249)
  }))
  const due = streams.map((s) => ({ ...s, raw: withdrawable(s, now), t: treasuries.get(s.treasury) })).filter((s) => s.raw > 0n && s.t)
  for (const s of due) s.t.owed += s.raw

  const list = [...treasuries.entries()]
  const held = await accountsMany(list.flatMap(([k, t]) => TOKEN_PROGRAMS.map((p) => ata(k, t.mint, p))), 4)
  list.forEach(([, t], i) => {
    const a = held[2 * i] || held[2 * i + 1]
    t.held = a ? u64(a.data, 64) : 0n
    t.free = max(0n, t.held - t.assigned)
    t.share = t.owed ? Math.min(1, Number(min(t.held, t.assigned)) / Number(t.owed)) : 0
  })
  const mints = [...new Set(list.map(([, t]) => t.mint))]
  const [price, dec, sym] = await Promise.all([prices(mints), decimals(mints), symbols(mints)])

  // A few people still use the program, so a stream or treasury with a transaction in the last year is left out.
  const found = []
  const put = (account, owner, position, mint, raw, backedShare, fee) => {
    if (raw <= 0n || !isWallet(owner) || owner === NONE || dec[mint] == null) return
    const amount = Number(raw) / 10 ** dec[mint] * fee
    const value = amount * (price[mint] || 0)
    if (value * backedShare >= 1) found.push({ account, row: row(owner, 'meanfi', position, sym[mint], amount, value, '', value * backedShare, mint) })
  }
  for (const s of due) put(s.pubkey, s.receiver, `${ sym[s.t.mint] } streamed to you on MeanFi, not withdrawn`, s.t.mint, s.raw, s.t.share, s.feeByTreasurer ? 1 : FEE)
  for (const [k, t] of list) put(k, t.treasurer, `${ sym[t.mint] } left in a MeanFi treasury`, t.mint, t.free, 1, FEE)
  const last = await lastActivity([...new Set(found.map((f) => f.account))])
  const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
  // One row per wallet and position, however many streams or treasuries are behind it.
  const byKey = new Map()
  for (const { row: r } of found.filter((f) => last.get(f.account) < cutoff)) {
    const e = byKey.get(`${ r.owner } ${ r.position }`)
    if (!e) byKey.set(`${ r.owner } ${ r.position }`, r)
    else for (const k of ['amount', 'value', 'backed']) e[k] += r[k]
  }
  log(`${ treasuries.size.toLocaleString() } treasuries, ${ streams.length.toLocaleString() } streams, ${ due.length.toLocaleString() } with tokens to withdraw; ${ found.length } worth $1 or more, ${ byKey.size } positions idle for a year`)
  return [...byKey.values()]
}

module.exports = { key: 'meanfi', scan }
