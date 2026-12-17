import { Contract, JsonRpcProvider } from "ethers";
import {
  POWER_LEDGER_ABI,
  POWER_LENS_ABI,
  ERC20_ABI,
  LGNS_BURN_GATE_ABI,
} from "./abis.js";

export const CFG = {
  chainId: 6714,
  explorer: (process.env.ANUBIS_EXPLORER || "https://anubisscan.io").replace(/\/$/, ""),
  powerLedger: process.env.POWER_LEDGER_CONTRACT || "0x9E68F61E2615cc1D2C4a2D0026bFc1EBFdf68C1b",
  powerLens: process.env.POWER_LENS_CONTRACT || "0xa69a60b8d97D43031C00F16742Eb6989553796fc",
  dai: process.env.DAI_TOKEN || "0x83fd06F0846d9D90B3016bF670Efe2E0B11cDe14",
  lgns: process.env.LGNS_TOKEN || "0x4D1D808a081FdAc440703b3765FC61f8028C06B8",
  ailgns: process.env.AILGNS_TOKEN || "0x256EdB652db43E721EC6A12B6b51b6967D3bb8cB",
};

const RPC_URLS = [
  (process.env.ANUBIS_RPC_URL || "https://rpc2.anubispace.org").trim(),
  "https://rpc.anubispace.org",
  "https://rpc3.anubispace.org",
  "https://rpc4.anubispace.org",
].filter((u, i, a) => a.indexOf(u) === i);

let providerPromise = null;

export function getProvider() {
  if (!providerPromise) {
    providerPromise = (async () => {
      for (const url of RPC_URLS) {
        try {
          const p = new JsonRpcProvider(url, CFG.chainId, { staticNetwork: true, batchMaxCount: 1 });
          await p.getBlockNumber();
          return p;
        } catch {
          /* try the next endpoint */
        }
      }
      providerPromise = null;
      throw new Error("No working Anubis RPC endpoint");
    })();
  }
  return providerPromise;
}

export function resetProvider() {
  providerPromise = null;
}

export function contracts(provider) {
  return {
    ledger: new Contract(CFG.powerLedger, POWER_LEDGER_ABI, provider),
    lens: new Contract(CFG.powerLens, POWER_LENS_ABI, provider),
    dai: new Contract(CFG.dai, ERC20_ABI, provider),
    lgns: new Contract(CFG.lgns, ERC20_ABI, provider),
    ailgns: new Contract(CFG.ailgns, ERC20_ABI, provider),
  };
}

const str = (v) => (v == null ? null : v.toString());
const num = (v) => (v == null ? null : Number(v));

/** Everything the dashboard needs, in one pass. Raw values stay as strings. */
export async function readDashboard(address) {
  const provider = await getProvider();
  const c = contracts(provider);

  const [
    block,
    quotaLeft,
    quotaCap,
    queuedDaiPower,
    powerRateBps,
    depositsOpen,
    activePower,
    pendingPower,
    queuedPowerOf,
    daiBalance,
    lgnsBalance,
    ailgnsBalance,
    lgnsDecimals,
    ailgnsDecimals,
    lgnsRate,
    ailgnsRate,
    minLgns,
    minAilgns,
    capLgns,
    capAilgns,
    queuedBurnPower,
    burnQueueLength,
    budgetLgnsPower,
    budgetAilgnsPower,
    gateAddr,
  ] = await Promise.all([
    provider.getBlockNumber(),
    c.lens.daiDepositRemainingToday().catch(() => null),
    c.lens.daiDepositCapToday().catch(() => null),
    c.ledger.queuedDaiPower().catch(() => null),
    c.ledger.powerRateBps().catch(() => null),
    c.ledger.depositsOpen().catch(() => null),
    c.ledger.activePowerOf(address).catch(() => null),
    c.ledger.pendingPowerOf(address).catch(() => null),
    c.ledger.queuedDaiPowerOf(address).catch(() => null),
    c.dai.balanceOf(address).catch(() => null),
    c.lgns.balanceOf(address).catch(() => null),
    c.ailgns.balanceOf(address).catch(() => null),
    c.lgns.decimals().then(Number).catch(() => 9),
    c.ailgns.decimals().then(Number).catch(() => 18),
    c.ledger.lgnsPowerRate().catch(() => null),
    c.ledger.ailgnsPowerRate().catch(() => null),
    c.ledger.minimumLgns().catch(() => null),
    c.ledger.minimumAilgns().catch(() => null),
    c.ledger.dailyBurnPowerCap().catch(() => null),
    c.ledger.dailyAilgnsBurnPowerCap().catch(() => null),
    c.ledger.queuedBurnPower().catch(() => null),
    c.ledger.burnQueueLength().catch(() => null),
    c.lens.burnBudgetRemainingToday().catch(() => null),
    c.lens.ailgnsBurnBudgetRemainingToday().catch(() => null),
    c.ledger.lgnsBurnGate().catch(() => null),
  ]);

  let minimumStake = null;
  let stakeOf = null;
  if (gateAddr && gateAddr !== "0x0000000000000000000000000000000000000000") {
    const gate = new Contract(gateAddr, LGNS_BURN_GATE_ABI, provider);
    [minimumStake, stakeOf] = await Promise.all([
      gate.minimumStake().catch(() => null),
      gate.stakeOf(address).catch(() => null),
    ]);
  }

  return {
    network: {
      block,
      depositsOpen,
      quotaLeft: str(quotaLeft),
      quotaCap: str(quotaCap),
      queuedDaiPower: str(queuedDaiPower),
      powerRateBps: str(powerRateBps),
      daiDecimals: 18,
    },
    wallet: {
      daiBalance: str(daiBalance),
      activePower: str(activePower),
      pendingPower: str(pendingPower),
      queuedPowerOf: str(queuedPowerOf),
    },
    burn: {
      lgnsRate: str(lgnsRate),
      ailgnsRate: str(ailgnsRate),
      minLgns: str(minLgns),
      minAilgns: str(minAilgns),
      capLgns: str(capLgns),
      capAilgns: str(capAilgns),
      queuedBurnPower: str(queuedBurnPower),
      burnQueueLength: num(burnQueueLength),
      budgetLgnsPower: str(budgetLgnsPower),
      budgetAilgnsPower: str(budgetAilgnsPower),
      minimumStake: str(minimumStake),
      stakeOf: str(stakeOf),
      lgnsBalance: str(lgnsBalance),
      ailgnsBalance: str(ailgnsBalance),
      lgnsDecimals,
      ailgnsDecimals,
    },
    updatedAt: new Date().toISOString(),
  };
}
