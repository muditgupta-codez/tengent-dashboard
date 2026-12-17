import { formatUnits } from "ethers";
import { getProvider, contracts } from "./chain.js";
import { participate, ActionError } from "./actions.js";
import {
  listEnabledWatchers,
  claimWatchCycle,
  clearWatchCycleClaim,
  recordWatchRun,
} from "./db.js";

/**
 * Per-account background watcher.
 *
 * A single poller in this process polls the shared lens quota and, when it can
 * cover an account's configured DAI amount, fires participate() for that
 * account with its imported signing key. Each account claims its settlement
 * cycle in Postgres (`watch_settings.last_fired_cycle`) before sending, so it
 * can fire at most once per settlement day even if ticks overlap.
 *
 * Settlement lands inside UTC hour 16 but can lag up to ~45 minutes, so we poll
 * the live lens value rather than timers. Polling only touches the RPC when at
 * least one account has the watcher enabled.
 */

const POLL_MS = Math.max(500, Number(process.env.WATCH_POLL_SECONDS || 2) * 1000);
const CONCURRENCY = Math.max(1, Number(process.env.WATCH_CONCURRENCY || 4));
const RETRY_DELAY_MS = Math.max(1000, Number(process.env.WATCH_RETRY_DELAY_SECONDS || 20) * 1000);
const MAX_PREFLIGHT_ATTEMPTS = Math.max(1, Number(process.env.WATCH_MAX_ATTEMPTS || 15));

/**
 * Settlement cycle key: the UTC date, shifted so the day starts at 16:00 UTC.
 * Anything before 16:00 UTC belongs to the previous cycle's date.
 */
export function currentCycleKey(now = new Date()) {
  return new Date(now.getTime() - 16 * 3600 * 1000).toISOString().slice(0, 10);
}

function errText(err) {
  return (err?.shortMessage || err?.message || String(err)).split("\n")[0].slice(0, 200);
}

// In-memory throttle for preflight-only failures (no deposit tx was sent).
// Key is `${userId}:${cycleKey}`. On preflight failure the DB claim is released
// and the next attempt waits RETRY_DELAY_MS, up to MAX_PREFLIGHT_ATTEMPTS.
const retryState = new Map();

export function startWatcher(pool) {
  let ticking = false;
  let stopped = false;

  async function fireOne(w, cycle, retryKey) {
    const claimed = await claimWatchCycle(pool, w.user_id, cycle);
    if (!claimed) return;

    const amountWhole = formatUnits(BigInt(w.amount_wei), 18);
    console.log(`[watcher] user ${w.user_id}: quota open — firing participate(${amountWhole} DAI) from ${w.address}`);

    try {
      const res = await participate(amountWhole, w);
      retryState.delete(retryKey);
      await recordWatchRun(pool, {
        userId: w.user_id,
        cycleKey: cycle,
        amountWei: w.amount_wei,
        status: "success",
        txHash: res.hash,
        approveHash: res.approveHash || null,
      }).catch((err) => console.error(`[watcher] could not record run: ${errText(err)}`));
      console.log(`[watcher] user ${w.user_id}: success ${res.hash}`);
    } catch (err) {
      const message = errText(err);
      const stage = err instanceof ActionError ? err.stage : "send";
      await recordWatchRun(pool, {
        userId: w.user_id,
        cycleKey: cycle,
        amountWei: w.amount_wei,
        status: "failed",
        error: message,
      }).catch((e) => console.error(`[watcher] could not record run: ${errText(e)}`));

      if (stage === "preflight") {
        // Nothing was broadcast, so it is safe to release the claim.
        await clearWatchCycleClaim(pool, w.user_id, cycle).catch(() => {});
        const prev = retryState.get(retryKey);
        retryState.set(retryKey, {
          attempts: (prev?.attempts || 0) + 1,
          nextAt: Date.now() + RETRY_DELAY_MS,
        });
      }
      console.error(`[watcher] user ${w.user_id}: failed (${stage}) — ${message}`);
    }
  }

  async function tick() {
    if (ticking || stopped) return;
    ticking = true;
    try {
      const watchers = await listEnabledWatchers(pool);
      if (!watchers.length) return;

      const provider = await getProvider();
      const c = contracts(provider);
      const [quotaLeft, depositsOpen] = await Promise.all([
        c.lens.daiDepositRemainingToday().catch(() => null),
        c.ledger.depositsOpen().catch(() => null),
      ]);
      if (quotaLeft == null || depositsOpen === false) return;

      const cycle = currentCycleKey();
      for (const k of retryState.keys()) {
        if (!k.endsWith(`:${cycle}`)) retryState.delete(k);
      }
      const now = Date.now();
      const due = watchers.filter((w) => {
        if (w.last_fired_cycle === cycle) return false;
        let amount;
        try {
          amount = BigInt(w.amount_wei);
        } catch {
          return false;
        }
        if (amount <= 0n || amount > quotaLeft) return false;
        const rs = retryState.get(`${w.user_id}:${cycle}`);
        if (rs && (rs.attempts >= MAX_PREFLIGHT_ATTEMPTS || rs.nextAt > now)) return false;
        return true;
      });
      if (!due.length) return;

      let index = 0;
      const workers = Array.from({ length: Math.min(CONCURRENCY, due.length) }, () =>
        (async () => {
          while (index < due.length) {
            const w = due[index++];
            const retryKey = `${w.user_id}:${cycle}`;
            try {
              await fireOne(w, cycle, retryKey);
            } catch (err) {
              console.error(`[watcher] user ${w.user_id}: unexpected error — ${errText(err)}`);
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
