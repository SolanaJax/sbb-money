// NFT drop machines: Candy Machine v1 config accounts and v2 machines (2021-23), all long finished, and Candy Machine
// v3 and Core Candy Machine machines that are fully minted or have had no activity for a year. Each holds rent for
// every item line of its collection, often several SOL, and its authority can withdraw it all ("withdraw"), which
// closes it. Few creators ever did.
const { scanProgram, lastActivity, memcmp, pk, u64 } = require('../lib/rpc')
const { discriminator } = require('../lib/idl')
const { solPrice } = require('../lib/prices')
const { isWallet, row, tally, plural } = require('../lib/rows')

const SOURCES = [
  ['cndyAnrLdpjq1Ssp1z8xxDsB8dxe7u4HL5Nxi2K5WXZ', 'Config'],
  ['cndy3Z4yapfJBmL3ShUp5exZKqR3z33thTzeNMm2gRZ', 'CandyMachine']
]
// Current machines, with where the authority sits; items redeemed and available follow at +96 and +104.
const CURRENT = [
  ['CndyV3LdqHUfDLmE5naZjVN8rBZz4tqhdefbAnjHG3JR', 16],
  ['CMACYFENjoBMHzapRXyo1JZkVS6EtaDDzkjMrmQLvr4J', 8]
]
const IDLE_DAYS = 365

const scan = async (log) => {
  const t = tally()
  for (const [program, account] of SOURCES) {
    const got = await scanProgram(program, [memcmp(0, discriminator(account))], { offset: 8, length: 32 })
    for (const a of got) t.add(pk(a.data, 0), a.lamports)
    log(`${ program.slice(0, 5) } ${ account }: ${ got.length.toLocaleString() } accounts`)
  }
  for (const [program, at] of CURRENT) {
    const got = await scanProgram(program, [memcmp(0, discriminator('CandyMachine'))], { offset: 0, length: at + 112 })
    const minted = got.filter((a) => u64(a.data, at + 104) > 0n && u64(a.data, at + 96) >= u64(a.data, at + 104))
    const rest = got.filter((a) => !minted.includes(a))
    const last = await lastActivity(rest.map((a) => a.pubkey))
    const cutoff = Date.now() / 1000 - IDLE_DAYS * 86400
    const idle = rest.filter((a) => last.get(a.pubkey) < cutoff)
    for (const a of [...minted, ...idle]) t.add(pk(a.data, at), a.lamports)
    log(`${ program.slice(0, 5) } CandyMachine: ${ got.length.toLocaleString() } machines, ${ minted.length.toLocaleString() } fully minted, ${ idle.length.toLocaleString() } idle for a year`)
  }
  const sol = await solPrice()
  return t.entries().filter(([owner]) => isWallet(owner)).map(([owner, { n, lamports }]) => row(owner, 'candy-machine',
    plural(n, 'Candy Machine', 'Candy Machines'), 'SOL', lamports / 1e9, (lamports / 1e9) * sol,
    'Rent held by NFT drop machines this wallet set up. Withdrawing closes the machine and pays it back.'))
}

module.exports = { key: 'candy-machine', scan }
