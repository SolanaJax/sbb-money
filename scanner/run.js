// Runs sources and saves their rows to out/<source>.json. `npm run scan` runs them all; `npm run scan -- tribeca realms`
// runs some. Rows under $1 are dropped, as on the site.
const fs = require('node:fs')
const path = require('node:path')

const SOURCES = ['program-buffers', 'candy-machine', 'vote-dead', 'dead-lsts', 'marinade-tickets', 'tensor', 'magic-eden', 'jupiter-lo-v1', 'tribeca', 'realms', 'bonfida-vesting', 'streamflow', 'serum-orders', 'unused-programs', 'wormhole', 'metaplex-auction-sales', 'metaplex-fixed-price', 'psyoptions', 'armada', 'ratex', '01-exchange', 'amulet', 'openbook-v1', 'serum-rent', 'lookup-tables', 'stake-inactive', 'auction-house-fees', 'gem-farm', 'stakepoint', 'raydium-farms', 'raydium-staking', 'serum-old', 'quarry-other', 'mercurial', 'token-swap', 'aldrin', 'hubble', 'audaces', 'sendit', 'meteora-dlmm-rent', 'token-2022-withheld', 'kamino-farms-rent', 'durable-nonces', 'mango-v4-rent', 'meteora-damm-v2-rent', 'orca-whirlpool-rent', 'raydium-clmm-rent', 'clockwork-threads', 'zebec', 'meanfi', 'magic-eden-pools', 'hyperspace', 'magic-eden-launchpad', 'sandglass', 'sharky', 'citrus', 'hydra', 'formfunction-editions', 'pump-creator-fees', 'meteora-lock-fees', 'raydium-locked-fees', 'launchlab-creator-fees', 'meteora-dbc-fees', 'raydium-creator-fees', 'realms-proposal-deposits', 'aurory-staking', 'strata-bonding', 'star-atlas-polis-locker', 'star-atlas-atlas-staking', 'star-atlas-score', 'orca-whirlpool-idle', 'raydium-clmm-idle', 'meteora-dlmm-idle', 'meteora-damm-v2-idle']
const MIN_USD = 1

const usd = (n) => '$' + Math.round(n).toLocaleString('en-US')

const run = async () => {
  const wanted = process.argv.slice(2).length ? process.argv.slice(2) : SOURCES
  fs.mkdirSync(path.join(__dirname, 'out'), { recursive: true })
  for (const key of wanted) {
    const source = require(`./sources/${ key }`)
    const t0 = Date.now()
    const log = (msg) => console.log(`  [${ key }] ${ msg }`)
    try {
      const rows = (await source.scan(log)).filter((r) => r.backed >= MIN_USD)
      fs.writeFileSync(path.join(__dirname, 'out', `${ key }.json`), JSON.stringify(rows))
      const wallets = new Set(rows.map((r) => r.owner)).size
      console.log(`${ key }: ${ usd(rows.reduce((s, r) => s + r.backed, 0)) } across ${ wallets.toLocaleString() } wallets (${ Math.round((Date.now() - t0) / 1000) }s)`)
    } catch (e) {
      // Its old out/<key>.json stays, so say so in the exit code: build-index.js would use the old rows.
      console.log(`${ key }: failed: ${ e.stack }`)
      process.exitCode = 1
    }
  }
}

// build-index.js indexes only these sources, so a source still being written never reaches the site.
if (require.main === module) run()

module.exports = { SOURCES }
