// An Anchor program's IDL as published on-chain (the account at createWithSeed(PDA([]), 'anchor:idl')), and the
// 8-byte discriminator Anchor puts at the start of each account type.
const crypto = require('node:crypto')
const zlib = require('node:zlib')
const { PublicKey } = require('@solana/web3.js')
const { accounts } = require('./rpc')

const idlAddress = async (program) => {
  const programId = new PublicKey(program)
  const [base] = PublicKey.findProgramAddressSync([], programId)
  return (await PublicKey.createWithSeed(base, 'anchor:idl', programId)).toBase58()
}

const fetchIdl = async (program) => {
  const [acc] = await accounts([await idlAddress(program)])
  if (!acc) return null
  const len = acc.data.readUInt32LE(40)
  return JSON.parse(zlib.inflateSync(acc.data.subarray(44, 44 + len)).toString())
}

const discriminator = (name) => crypto.createHash('sha256').update(`account:${ name }`).digest().subarray(0, 8)

module.exports = { fetchIdl, discriminator }
