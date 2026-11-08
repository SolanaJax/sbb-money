// RAY staking on Raydium (the single-token pool on farm program v3, still paying RAY): staked RAY, RAY earned but not
// claimed, and the stake records' deposits that withdrawing pays back. Raydium still runs it, so it is kept apart
// from raydium-farms, whose farms all ended. Rewards are counted only as far as the pool's reward vault holds RAY.
const { farmRows, STAKING_POOL } = require('./raydium-farms')

const scan = (log) => farmRows(log, (key) => key === STAKING_POOL, 'raydium-staking', () => 'RAY staking')

module.exports = { key: 'raydium-staking', scan }
