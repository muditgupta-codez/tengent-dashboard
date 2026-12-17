/**
 * Deployed ABI subset for AWAKE protocol on Anubis Chain (6714).
 * Addresses and ABIs were verified against the live contracts (see the root
 * project's README) — do not replace these with guesses.
 */

export const POWER_LEDGER_ABI = [
  "function dailyDaiDepositCap() view returns (uint256)",
  "function dailyDaiPowerCap() view returns (uint256)",
  "function queuedDaiPower() view returns (uint256)",
  "function daiQueueLength() view returns (uint256)",
  "function powerRateBps() view returns (uint256)",
  "function minimumDai() view returns (uint256)",
  "function depositsOpen() view returns (bool)",
  "function totalActivePower() view returns (uint256)",
  "function totalPowerRecorded() view returns (uint256)",
  "function activePowerOf(address user) view returns (uint256)",
  "function pendingPowerOf(address user) view returns (uint256)",
  "function totalPowerOf(address user) view returns (uint256)",
  "function queuedDaiPowerOf(address user) view returns (uint256)",
  "function lgnsPowerRate() view returns (uint256)",
  "function ailgnsPowerRate() view returns (uint256)",
  "function minimumLgns() view returns (uint256)",
  "function minimumAilgns() view returns (uint256)",
  "function dailyBurnPowerCap() view returns (uint256)",
  "function dailyAilgnsBurnPowerCap() view returns (uint256)",
  "function queuedBurnPower() view returns (uint256)",
  "function burnQueueLength() view returns (uint256)",
  "function lgnsBurnGate() view returns (address)",
  "function participate(uint256 daiAmount)",
  "function burnForPower(uint256 lgnsAmount)",
  "function burnAilgnsForPower(uint256 ailgnsAmount, uint256 minPower, uint256 deadline)",
];

export const POWER_LENS_ABI = [
  "function ledger() view returns (address)",
  "function daiDepositRemainingToday() view returns (uint256)",
  "function daiDepositCapToday() view returns (uint256)",
  "function daiBudgetRemainingToday() view returns (uint256)",
  "function burnBudgetRemainingToday() view returns (uint256)",
  "function ailgnsBurnBudgetRemainingToday() view returns (uint256)",
];

export const LGNS_BURN_GATE_ABI = [
  "function minimumStake() view returns (uint256)",
  "function stakeOf(address user) view returns (uint256)",
];

export const ERC20_ABI = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
];
