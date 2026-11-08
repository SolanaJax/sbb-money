// Runs every step of a one-step plan on a local surfpool fork of mainnet, the way the page does: send the first step,
// plan again from the fork once it lands, repeat. Per step it prints what the plan showed and what the wallet really
// got (SOL, and every token account it owns, by mint). The fork skips signature checks, so steps run unsigned; nothing
// reaches mainnet. The fork reads mainnet through the preview server's relay (from the repo root:
// node --env-file=.env serve.cjs v2 8787), so no RPC key is needed here. Needs surfpool on the PATH.
// Usage, from sbb-money/tools/:
//   node onestep-fork.cjs run <planner> <wallet...>    starts a fork, runs every step for each wallet, stops the fork
//   node onestep-fork.cjs start                          starts a fork and keeps it running until Ctrl-C (for
//                                                        FORK=http://127.0.0.1:18999 node onestep-browser.cjs ...)
// PORT=<n> picks the fork's port (default 18999). FORK=<url> runs on a fork you already started instead of a new one.
// A plan that has to wait (p.wait seconds) is waited for; WARP=1 moves the fork one epoch on instead (surfpool's
// surfnet_timeTravel), for waits measured in epochs, like a stake account unstaking. RECOVER=<path> tests another copy
// of recover.js.
const { spawn } = require('node:child_process')
const { R, SITE, web3, forkRpc } = require('./onestep-lib.cjs')

const PORT = Number(process.env.PORT || 18999)
const TOKEN_PROGRAMS = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const startFork = async () => {
  const child = spawn('surfpool', ['start', '--rpc-url', `${ SITE }/api/rpc`, '-p', String(PORT), '-w', String(PORT + 1),
    '--no-tui', '--no-studio', '--no-deploy', '--ci', '--skip-signature-verification'], { stdio: 'ignore' })
  const url = `http://127.0.0.1:${ PORT }`
  for (let i = 0; i < 60; i++) {
    await sleep(1000)
    const ok = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSlot' }) }).then((r) => r.ok).catch(() => false)
    if (ok) {
      console.log(`fork on ${ url }, pid ${ child.pid }`)
      return { url, child }
    }
  }
  child.kill()
  throw new Error('surfpool did not start')
}

// The wallet's token balances by mint, read in base64 (mint @0, amount @64 in both token programs).
const tokens = async (rpc, owner) => {
  const out = new Map()
  for (const programId of TOKEN_PROGRAMS) {
    const got = await rpc('getTokenAccountsByOwner', [owner, { programId }, { encoding: 'base64', commitment: 'confirmed' }])
    for (const a of got.value) {
      const d = Buffer.from(a.account.data[0], 'base64')
      const mint = new web3.PublicKey(d.subarray(0, 32)).toBase58()
      out.set(mint, (out.get(mint) || 0n) + d.readBigUInt64LE(64))
    }
  }
  return out
}

const shown = (s) => [
  s.kind,
  s.items ? `${ s.items.length } items` : '',
  s.total !== undefined ? `${ (Number(s.total) / 1e9).toFixed(9) } SOL` : '',
  ...['gains', 'totals'].map((m) => (s[m] instanceof Map ? [...s[m]].map(([mint, a]) => `${ a } raw ${ mint.slice(0, 6) }`).join(', ') : ''))
].filter(Boolean).join(' | ')

// Sends a step's unsigned transaction to the fork and waits for its status.
const send = async (base, tx) => {
  const sig = await base('sendTransaction', [Buffer.from(tx.serialize()).toString('base64'), { encoding: 'base64', skipPreflight: true }])
  let st = null
  for (let k = 0; k < 40 && !(st && st.confirmationStatus); k++) {
    await sleep(500)
    st = (await base('getSignatureStatuses', [[sig]])).value[0]
  }
  return st
}

const wait = async (rpc, p) => {
  if (!process.env.WARP) {
    console.log(`  page: wait ${ p.wait } s`)
    return sleep((p.wait + 5) * 1000)
  }
  const { epoch } = await rpc.base('getEpochInfo', [])
  console.log(`  page: wait ${ p.wait } s; moving the fork from epoch ${ epoch } to ${ epoch + 1 }`)
  await rpc.base('surfnet_timeTravel', [{ absoluteEpoch: epoch + 1 }])
  return sleep(2000)
}

const runWallet = async (rpc, fn, owner) => {
  const { base } = rpc
  console.log(`== ${ owner }`)
  await base('requestAirdrop', [owner, 1e9])
  await sleep(1000)
  let p = await R[fn](rpc, owner)
  let n = 0
  while (p && n < 40) {
    if (!p.steps.length && p.wait) {
      await wait(rpc, p)
      p = await R[fn](rpc, owner)
      continue
    }
    if (!p.steps.length) break
    n++
    const s = p.steps[0]
    const [solBefore, tokBefore] = [(await base('getBalance', [owner])).value, await tokens(rpc, owner)]
    const st = await send(base, s.tx)
    const [solAfter, tokAfter] = [(await base('getBalance', [owner])).value, await tokens(rpc, owner)]
    const moved = [...new Set([...tokBefore.keys(), ...tokAfter.keys()])]
      .map((m) => [m, (tokAfter.get(m) || 0n) - (tokBefore.get(m) || 0n)]).filter(([, d]) => d !== 0n)
    console.log(`  step ${ n }: ${ st && st.err ? `FAILED ${ JSON.stringify(st.err) }` : st ? 'landed' : 'no status' }`)
    console.log(`    showed: ${ shown(s) }`)
    console.log(`    wallet: SOL ${ ((solAfter - solBefore) / 1e9).toFixed(9) }${ moved.length ? `; tokens ${ moved.map(([m, d]) => `${ d } raw ${ m.slice(0, 6) }`).join(', ') }` : '' }`)
    if (!st || st.err) break
    p = await R[fn](rpc, owner)
  }
  const after = p && p.steps.length ? `${ p.steps.length } steps still planned` : p && p.wait ? 'waiting' : 'nothing left to do'
  console.log(`  after: ${ after }${ p && p.left && p.left.length ? `; left: ${ p.left.map((l) => l.text).join(' / ') }` : '' }`)
}

;(async () => {
  const [mode, fn, ...owners] = process.argv.slice(2)
  if (mode === 'start') {
    const { child } = await startFork()
    process.on('SIGINT', () => { child.kill(); process.exit(0) })
    return
  }
  if (mode !== 'run' || !R[fn] || !owners.length) {
    console.log('Usage: node onestep-fork.cjs run <planner> <wallet...> | start')
    process.exit(1)
  }
  const fork = process.env.FORK ? { url: process.env.FORK } : await startFork()
  try {
    const rpc = forkRpc(fork.url)
    for (const owner of owners) await runWallet(rpc, fn, owner)
  } finally {
    if (fork.child) fork.child.kill()
  }
})()
