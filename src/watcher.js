import { formatUnits } from "ethers";
import { getProvider, contracts } from "./chain.js";
import { participate, burn, ActionError } from "./actions.js";
import {
  listEnabledWatchers,
  claimWatchCycle,
  clearWatchCycleClaim,
  claimLgnsWatchCycle,
  clearLgnsWatchCycleClaim,
  recordWatchRun,
} from "./db.js";

/**
 * Per-account background watchers.
 *
 * One poller in this process watches the live shared DAI quota and LGNS burn
 * budget. Supply for both is injected twice a day, at 04:00 and 16:00 UTC. When
 * a window can cover an account's configured amount, it fires the matching
 * action (participate() or burnForPower() for LGNS) with that account's
 * imported signing key. Each account claims each watcher's 12-hour supply
 * window in Postgres before sending, so every watcher fires at most once per
 * supply window even if ticks overlap.
 *
 * The lens values update on-chain at the window boundary, so we poll the live
 * readings rather than timers. Polling only touches the RPC when at least one
 * account has a watcher enabled.
 */

const POLL_MS = Math.max(500, Number(process.env.WATCH_POLL_SECONDS || 2) * 1000);
const CONCURRENCY = Math.max(1, Number(process.env.WATCH_CONCURRENCY || 4));
const RETRY_DELAY_MS = Math.max(1000, Number(process.env.WATCH_RETRY_DELAY_SECONDS || 20) * 1000);
const MAX_PREFLIGHT_ATTEMPTS = Math.max(1, Number(process.env.WATCH_MAX_ATTEMPTS || 15));
const DAI_DECIMALS = 18;
const LGNS_DECIMALS = 9;
const SUPPLY_WINDOW_MS = 12 * 3600 * 1000;
// Supply windows start at 04:00 and 16:00 UTC. Shifting by 4h puts the 12-hour
// window boundaries on whole multiples of SUPPLY_WINDOW_MS.
const SUPPLY_WINDOW_OFFSET_MS = 4 * 3600 * 1000;

/**
 * Supply-window key: the most recent 04:00 or 16:00 UTC boundary, as an ISO
 * timestamp. Accounts may fire once per window, so the watcher can trigger at
 * both daily supply injections.
 */
export function currentCycleKey(now = new Date()) {
  const shifted = now.getTime() - SUPPLY_WINDOW_OFFSET_MS;
  const windowStart = Math.floor(shifted / SUPPLY_WINDOW_MS) * SUPPLY_WINDOW_MS + SUPPLY_WINDOW_OFFSET_MS;
  return new Date(windowStart).toISOString();
}

function errText(err) {
  return (err?.shortMessage || err?.message || String(err)).split("\n")[0].slice(0, 200);
}

// In-memory throttle for preflight-only failures (no tx was sent).
// Key is `${kind}:${walletId}:${cycleKey}`. On preflight failure the DB claim is
// released and the next attempt waits RETRY_DELAY_MS, up to MAX_PREFLIGHT_ATTEMPTS.
const retryState = new Map();

function recordPreflightFailure(retryKey, clearClaim) {
  return clearClaim().catch(() => {}).then(() => {
    const prev = retryState.get(retryKey);
    retryState.set(retryKey, {
      attempts: (prev?.attempts || 0) + 1,
      nextAt: Date.now() + RETRY_DELAY_MS,
    });
  });
}

export function startWatcher(pool) {
  let ticking = false;
  let stopped = false;

  async function fireDai(w, cycle, retryKey) {
    const claimed = await claimWatchCycle(pool, w.wallet_id, cycle);
    if (!claimed) return;

    const amountWhole = formatUnits(BigInt(w.amount_wei), DAI_DECIMALS);
    console.log(`[watcher] wallet ${w.wallet_id} (user ${w.user_id}): DAI quota open — firing participate(${amountWhole} DAI) from ${w.address}`);

    try {
      const res = await participate(amountWhole, w);
      retryState.delete(retryKey);
      await recordWatchRun(pool, {
        userId: w.user_id,
        walletId: w.wallet_id,
        kind: "dai",
        cycleKey: cycle,
        amountWei: w.amount_wei,
        status: "success",
        txHash: res.hash,
        approveHash: res.approveHash || null,
      }).catch((err) => console.error(`[watcher] could not record run: ${errText(err)}`));
      console.log(`[watcher] wallet ${w.wallet_id}: DAI success ${res.hash}`);
    } catch (err) {
      const message = errText(err);
      const stage = err instanceof ActionError ? err.stage : "send";
      await recordWatchRun(pool, {
        userId: w.user_id,
        walletId: w.wallet_id,
        kind: "dai",
        cycleKey: cycle,
        amountWei: w.amount_wei,
        status: "failed",
        error: message,
      }).catch((e) => console.error(`[watcher] could not record run: ${errText(e)}`));

      if (stage === "preflight") {
        // Nothing was broadcast, so it is safe to release the claim.
        await recordPreflightFailure(retryKey, () => clearWatchCycleClaim(pool, w.wallet_id, cycle));
      }
      console.error(`[watcher] wallet ${w.wallet_id}: DAI failed (${stage}) — ${message}`);
    }
  }

  async function fireLgns(w, cycle, retryKey) {
    const claimed = await claimLgnsWatchCycle(pool, w.wallet_id, cycle);
    if (!claimed) return;

    const amountWhole = formatUnits(BigInt(w.lgns_amount), LGNS_DECIMALS);
    console.log(`[watcher] wallet ${w.wallet_id} (user ${w.user_id}): LGNS burn budget open — firing burnForPower(${amountWhole} LGNS) from ${w.address}`);

    try {
      const res = await burn("lgns", amountWhole, w);
      retryState.delete(retryKey);
      await recordWatchRun(pool, {
        userId: w.user_id,
        walletId: w.wallet_id,
        kind: "lgns",
        cycleKey: cycle,
        amountWei: w.lgns_amount,
        status: "success",
        txHash: res.hash,
        approveHash: res.approveHash || null,
      }).catch((err) => console.error(`[watcher] could not record run: ${errText(err)}`));
      console.log(`[watcher] wallet ${w.wallet_id}: LGNS success ${res.hash}`);
    } catch (err) {
      const message = errText(err);
      const stage = err instanceof ActionError ? err.stage : "send";
      await recordWatchRun(pool, {
        userId: w.user_id,
        walletId: w.wallet_id,
        kind: "lgns",
        cycleKey: cycle,
        amountWei: w.lgns_amount,
        status: "failed",
        error: message,
      }).catch((e) => console.error(`[watcher] could not record run: ${errText(e)}`));

      if (stage === "preflight") {
        // Nothing was broadcast, so it is safe to release the claim.
        await recordPreflightFailure(retryKey, () => clearLgnsWatchCycleClaim(pool, w.wallet_id, cycle));
      }
      console.error(`[watcher] wallet ${w.wallet_id}: LGNS failed (${stage}) — ${message}`);
    }
  }

  async function tick() {
    if (ticking || stopped) return;
    ticking = true;
    try {
      const watchers = await listEnabledWatchers(pool);
      if (!watchers.length) return;
      const hasDai = watchers.some((w) => w.enabled === true);
      const hasLgns = watchers.some((w) => w.lgns_enabled === true);
      if (!hasDai && !hasLgns) return;

      const provider = await getProvider();
      const c = contracts(provider);
      const [quotaLeft, depositsOpen, lgnsBudgetLeft, lgnsRate] = await Promise.all([
        hasDai ? c.lens.daiDepositRemainingToday().catch(() => null) : null,
        hasDai ? c.ledger.depositsOpen().catch(() => null) : null,
        hasLgns ? c.lens.burnBudgetRemainingToday().catch(() => null) : null,
        hasLgns ? c.ledger.lgnsPowerRate().catch(() => null) : null,
      ]);

      const cycle = currentCycleKey();
      for (const k of retryState.keys()) {
        if (!k.endsWith(`:${cycle}`)) retryState.delete(k);
      }
      const now = Date.now();
      const retryReady = (retryKey) => {
        const rs = retryState.get(retryKey);
        return !rs || (rs.attempts < MAX_PREFLIGHT_ATTEMPTS && rs.nextAt <= now);
      };

      // Group by wallet so both watchers for the same wallet run sequentially
      // (avoids nonce collisions), while different wallets run concurrently.
      const batches = new Map();
      const addTask = (walletId, task) => {
        if (!batches.has(walletId)) batches.set(walletId, []);
        batches.get(walletId).push(task);
      };

      if (quotaLeft != null && depositsOpen !== false) {
        for (const w of watchers) {
          if (w.enabled !== true || w.last_fired_cycle === cycle) continue;
          let amt;
          try {
            amt = BigInt(w.amount_wei);
          } catch {
            continue;
          }
          if (amt <= 0n || amt > quotaLeft) continue;
          const retryKey = `dai:${w.wallet_id}:${cycle}`;
          if (!retryReady(retryKey)) continue;
          addTask(w.wallet_id, { kind: "dai", w, retryKey });
        }
      }

      if (lgnsBudgetLeft != null && lgnsRate != null && lgnsRate > 0n) {
        for (const w of watchers) {
          if (w.lgns_enabled !== true || w.lgns_last_fired_cycle === cycle) continue;
          let amt;
          try {
            amt = BigInt(w.lgns_amount);
          } catch {
            continue;
          }
          if (amt <= 0n) continue;
          const grossPower = (amt * lgnsRate) / 10n ** BigInt(LGNS_DECIMALS);
          if (grossPower <= 0n || grossPower > lgnsBudgetLeft) continue;
          const retryKey = `lgns:${w.wallet_id}:${cycle}`;
          if (!retryReady(retryKey)) continue;
          addTask(w.wallet_id, { kind: "lgns", w, retryKey });
        }
      }

      const due = [...batches.values()];
      if (!due.length) return;

      let index = 0;
      const workers = Array.from({ length: Math.min(CONCURRENCY, due.length) }, () =>
        (async () => {
          while (index < due.length) {
            const batch = due[index++];
            for (const task of batch) {
              try {
                if (task.kind === "dai") await fireDai(task.w, cycle, task.retryKey);
                else await fireLgns(task.w, cycle, task.retryKey);
              } catch (err) {
                console.error(`[watcher] wallet ${task.w.wallet_id} (${task.kind}): unexpected error — ${errText(err)}`);
              }
            }
          }
        })()
      );
      await Promise.allSettled(workers);
    } catch (err) {
      console.error(`[watcher] tick error — ${errText(err)}`);
    } finally {
      ticking = false;
    }
  }

  const timer = setInterval(tick, POLL_MS);
  tick();
  console.log(`[watcher] started · poll ${POLL_MS}ms · concurrency ${CONCURRENCY}`);

  return function stop() {
    stopped = true;
    clearInterval(timer);
  };
}
