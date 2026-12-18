import { Contract, Wallet, parseUnits, formatUnits } from "ethers";
import { CFG, getProvider, contracts } from "./chain.js";
import { POWER_LEDGER_ABI, ERC20_ABI, LGNS_BURN_GATE_ABI } from "./abis.js";
import { decryptSecret, getMasterKey } from "./crypto.js";

export class ActionError extends Error {
  constructor(message, status = 400, stage = "preflight") {
    super(message);
    this.status = status;
    // "preflight" = no deposit tx was sent (safe to retry);
    // "send" = a transaction may have been broadcast (do NOT auto-retry).
    this.stage = stage;
  }
}

function unitStr(v, decimals = 18) {
  const s = formatUnits(v, decimals);
  if (!s.includes(".")) return s;
  return s.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}

function errText(err) {
  return (err?.shortMessage || err?.reason || err?.message || String(err)).split("\n")[0].slice(0, 200);
}

function requireSigner(row) {
  if (!row) throw new ActionError("No wallet linked.", 409);
  if (row.kind !== "key" || !row.ciphertext) {
    throw new ActionError("This wallet is watch-only. Import a seed phrase to sign transactions.", 409);
  }
}

function getSigner(row, provider) {
  const key = decryptSecret(
    { ciphertext: row.ciphertext, iv: row.iv, tag: row.tag },
    getMasterKey(process.env.DATA_DIR || "./data")
  );
  let wallet;
  try {
    wallet = new Wallet(key, provider);
  } catch {
    throw new ActionError("The stored signing key could not be unlocked.", 500);
  }
  if (wallet.address.toLowerCase() !== String(row.address).toLowerCase()) {
    throw new ActionError("The stored key does not match the linked address.", 500);
  }
  return wallet;
}

function parseAmount(input, decimals, symbol) {
  const raw = String(input ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(raw)) throw new ActionError(`Enter a ${symbol} amount greater than zero.`);
  let amount;
  try {
    amount = parseUnits(raw, decimals);
  } catch {
    throw new ActionError(`Invalid ${symbol} amount — at most ${decimals} decimal places.`);
  }
  if (amount <= 0n) throw new ActionError(`Enter a ${symbol} amount greater than zero.`);
  return amount;
}

async function waitReceipt(provider, hash, label, stage = "send") {
  let receipt;
  try {
    receipt = await provider.waitForTransaction(hash, 1, 180_000);
  } catch (err) {
    throw new ActionError(`Waiting for the ${label} receipt failed: ${errText(err)}`, 502, stage);
  }
  if (!receipt) throw new ActionError(`${label} was not confirmed within 3 minutes: ${hash}`, 504, stage);
  if (receipt.status === 0) throw new ActionError(`${label} reverted: ${hash}`, 502, stage);
  return receipt;
}

async function approveIfNeeded({ provider, signer, tokenAddress, spender, amount, address, symbol }) {
  const token = new Contract(tokenAddress, ERC20_ABI, provider);
  const current = await token.allowance(address, spender).catch(() => 0n);
  if (current >= amount) return { hash: null };
  const writable = new Contract(tokenAddress, ERC20_ABI, signer);
  let tx;
  try {
    tx = await writable.approve(spender, amount);
  } catch (err) {
    throw new ActionError(`Approval failed: ${errText(err)}`, 502);
  }
  await waitReceipt(provider, tx.hash, `${symbol} approval`, "preflight");
  return { hash: tx.hash };
}

function txResult(hash, approveHash, receipt) {
  return {
    hash,
    approveHash: approveHash || null,
    explorerUrl: `${CFG.explorer}/tx/${hash}`,
    block: receipt.blockNumber,
  };
}

export async function participate(amountInput, row) {
  requireSigner(row);
  const provider = await getProvider();
  const c = contracts(provider);
  const address = row.address;
  const amount = parseAmount(amountInput, 18, "DAI");

  const [quotaLeft, depositsOpen, balance, minDai] = await Promise.all([
    c.lens.daiDepositRemainingToday().catch(() => null),
    c.ledger.depositsOpen().catch(() => null),
    c.dai.balanceOf(address).catch(() => null),
    c.ledger.minimumDai().catch(() => null),
  ]);

  if (depositsOpen === false) throw new ActionError("Deposits are closed on the contract right now.");
  if (minDai != null && amount < minDai) {
    throw new ActionError(`Below the minimum deposit (${unitStr(minDai)} DAI).`);
  }
  if (quotaLeft != null && amount > quotaLeft) {
    throw new ActionError(`Only ${unitStr(quotaLeft)} DAI of today's quota is left.`);
  }
  if (balance != null && balance < amount) {
    throw new ActionError(`Wallet holds ${unitStr(balance)} DAI — not enough for ${unitStr(amount)} DAI.`);
  }

  const signer = getSigner(row, provider);
  const approval = await approveIfNeeded({
    provider, signer, tokenAddress: CFG.dai, spender: CFG.powerLedger, amount, address, symbol: "DAI",
  });

  const ledger = new Contract(CFG.powerLedger, POWER_LEDGER_ABI, signer);
  const gasPrice = (await provider.getFeeData()).gasPrice;
  let tx;
  try {
    tx = await ledger.participate(amount, gasPrice != null ? { gasPrice } : {});
  } catch (err) {
    throw new ActionError(`Participate failed: ${errText(err)}`, 502, "send");
  }
  const receipt = await waitReceipt(provider, tx.hash, "participate");
  return txResult(tx.hash, approval.hash, receipt);
}

async function burnPreflight(kind, amountInput, row) {
  if (kind !== "lgns" && kind !== "ailgns") throw new ActionError("Unknown burn type.");
  requireSigner(row);
  const isLgns = kind === "lgns";
  const provider = await getProvider();
  const c = contracts(provider);
  const address = row.address;
  const symbol = isLgns ? "LGNS" : "AiLGNS";

  const decimals = await (isLgns ? c.lgns : c.ailgns)
    .decimals()
    .then(Number)
    .catch(() => (isLgns ? 9 : 18));
  const amount = parseAmount(amountInput, decimals, symbol);

  const token = isLgns ? c.lgns : c.ailgns;
  const [balance, rate, minimum, budgetPower, gateAddr] = await Promise.all([
    token.balanceOf(address).catch(() => null),
    (isLgns ? c.ledger.lgnsPowerRate() : c.ledger.ailgnsPowerRate()).catch(() => null),
    (isLgns ? c.ledger.minimumLgns() : c.ledger.minimumAilgns()).catch(() => null),
    isLgns ? Promise.resolve(null) : c.lens.ailgnsBurnBudgetRemainingToday().catch(() => null),
    isLgns ? c.ledger.lgnsBurnGate().catch(() => null) : Promise.resolve(null),
  ]);

  if (isLgns && gateAddr && gateAddr !== "0x0000000000000000000000000000000000000000") {
    const gate = new Contract(gateAddr, LGNS_BURN_GATE_ABI, provider);
    const [minimumStake, stakeOf] = await Promise.all([
      gate.minimumStake().catch(() => null),
      gate.stakeOf(address).catch(() => null),
    ]);
    if (minimumStake != null && stakeOf != null && stakeOf < minimumStake) {
      throw new ActionError(
        `Burning LGNS requires a stake of at least ${unitStr(minimumStake, decimals)} LGNS ` +
          `(yours: ${unitStr(stakeOf, decimals)}). Stake in the dApp's LGNS tab first.`
      );
    }
  }

  if (minimum != null && amount < minimum) {
    throw new ActionError(`Below the minimum burn (${unitStr(minimum, decimals)} ${symbol}).`);
  }
  if (balance != null && balance < amount) {
    throw new ActionError(`Wallet holds ${unitStr(balance, decimals)} ${symbol} — not enough.`);
  }
  if (rate == null || rate === 0n) {
    throw new ActionError(
      isLgns
        ? "LGNS Power rate reads 0 right now — a burn would credit no Power."
        : "AiLGNS Power rate is 0 right now — a burn would credit no Power."
    );
  }
  const grossPower = (amount * rate) / 10n ** BigInt(decimals);
  // The LGNS lens burn budget is not the gate's cap: it can read 0 while the
  // daily 03:59 UTC gate opening still accepts burns. Only AiLGNS uses it here.
  if (!isLgns && budgetPower != null && grossPower > budgetPower) {
    throw new ActionError(
      `Burn budget exhausted: this burn is worth ${unitStr(grossPower)} Power but only ` +
        `${unitStr(budgetPower)} Power is left today.`
    );
  }

  const signer = getSigner(row, provider);
  return { provider, c, address, isLgns, symbol, decimals, amount, grossPower, signer };
}

export async function burn(kind, amountInput, row) {
  const ctx = await burnPreflight(kind, amountInput, row);
  const { provider, address, isLgns, symbol, decimals, amount, grossPower, signer } = ctx;
  const approval = await approveIfNeeded({
    provider, signer, tokenAddress: isLgns ? CFG.lgns : CFG.ailgns, spender: CFG.powerLedger, amount, address, symbol,
  });

  const ledger = new Contract(CFG.powerLedger, POWER_LEDGER_ABI, signer);
  const feeData = await provider.getFeeData();
  const overrides = feeData.gasPrice != null ? { gasPrice: feeData.gasPrice } : {};
  let tx;
  if (isLgns) {
    try {
      tx = await ledger.burnForPower(amount, overrides);
    } catch (err) {
      throw new ActionError(`LGNS burn failed: ${errText(err)}`, 502, "send");
    }
  } else {
    const slippageBps = BigInt(Number(process.env.BURN_SLIPPAGE_BPS || 500));
    const minPower = (grossPower * (10_000n - slippageBps)) / 10_000n;
    const deadline = BigInt(Math.floor(Date.now() / 1000) + Number(process.env.BURN_DEADLINE_SECONDS || 600));
    try {
      tx = await ledger.burnAilgnsForPower(amount, minPower, deadline, overrides);
    } catch (err) {
      throw new ActionError(`AiLGNS burn failed: ${errText(err)}`, 502, "send");
    }
  }
  const receipt = await waitReceipt(provider, tx.hash, `${symbol} burn`);
  return txResult(tx.hash, approval.hash, receipt);
}

/**
 * Preflight, approve and pre-sign an LGNS burn ahead of the 03:59 UTC gate
 * opening. The gate is only open for the first block(s) of the day, so the
 * watcher signs this before the opening and broadcasts it the moment the
 * 03:58:59 UTC block lands. Nothing is broadcast here except a needed approval
 * (which is valid before the gate opens).
 */
export async function prepareLgnsBurnForGate(amountInput, row) {
  const ctx = await burnPreflight("lgns", amountInput, row);
  const { provider, c, address, decimals, amount, signer } = ctx;

  const approval = await approveIfNeeded({
    provider, signer, tokenAddress: CFG.lgns, spender: CFG.powerLedger, amount, address, symbol: "LGNS",
  });

  const feeData = await provider.getFeeData();
  let gasPrice = feeData.gasPrice;
  if (process.env.LGNS_GATE_GAS_PRICE_GWEI) {
    try {
      gasPrice = parseUnits(String(process.env.LGNS_GATE_GAS_PRICE_GWEI).trim(), 9);
    } catch {
      throw new ActionError("LGNS_GATE_GAS_PRICE_GWEI is not a valid gwei amount.");
    }
  }
  if (gasPrice == null || gasPrice <= 0n) {
    throw new ActionError("Could not read the network gas price for the LGNS burn.");
  }
  const gasLimit = BigInt(process.env.LGNS_GATE_GAS_LIMIT || 400000);
  const gasCost = gasLimit * gasPrice;
  const nativeBalance = await provider.getBalance(address).catch(() => null);
  if (nativeBalance != null && nativeBalance < gasCost) {
    throw new ActionError(
      `Wallet holds ${unitStr(nativeBalance)} DAI for gas — not enough for the LGNS burn gas (${unitStr(gasCost)} DAI).`
    );
  }

  const nonce = await provider.getTransactionCount(address, "pending");
  const ledger = new Contract(CFG.powerLedger, POWER_LEDGER_ABI, provider);
  const txReq = await ledger.burnForPower.populateTransaction(amount, {
    gasLimit,
    gasPrice,
    nonce,
    chainId: CFG.chainId,
  });
  let signedTx;
  try {
    // Explicit legacy type 0 matches the chain's burn transactions (base fee 0).
    signedTx = await signer.signTransaction({ ...txReq, type: 0 });
  } catch (err) {
    throw new ActionError(`Could not sign the LGNS burn: ${errText(err)}`);
  }
  return {
    signedTx,
    approveHash: approval.hash || null,
    amountWei: amount.toString(),
    amountWhole: formatUnits(amount, decimals),
  };
}

/** Broadcast a pre-signed LGNS burn and wait for its receipt. */
export async function sendPreparedLgnsBurn(prepared) {
  const provider = await getProvider();
  let tx;
  try {
    tx = await provider.broadcastTransaction(prepared.signedTx);
  } catch (err) {
    throw new ActionError(`LGNS burn failed: ${errText(err)}`, 502, "send");
  }
  const receipt = await waitReceipt(provider, tx.hash, "LGNS burn");
  return txResult(tx.hash, prepared.approveHash || null, receipt);
}
