import { formatUnits } from "ethers";
import { getProvider, contracts } from "./chain.js";
import {
  participate,
  prepareLgnsBurnForGate,
  sendPreparedLgnsBurn,
  ActionError,
} from "./actions.js";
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
 * DAI: one poller watches the live shared DAI quota, which refills twice a day
 * at 04:00 and 16:00 UTC. When the quota can cover an account's configured
 * amount, it fires participate() with that account's imported signing key.
 * Each account claims each 12-hour supply window in Postgres before sending,
 * so every watcher fires at most once per window even if ticks overlap.
 *
 * LGNS: the LgnsBurnGate opens at 03:59:00 UTC daily (dayStart + 43,140s) and
 * its 200,000 LGNS daily cap is consumed in the first block or two. The lens
 * burnBudgetRemainingToday() reads 0 at that opening, so it cannot be used as
 * the trigger. Instead the watcher preflights and pre-signs just before the
 * gate opens, polls block timestamps, and broadcasts as soon as the 03:58:59
 * UTC block is observed so the transaction lands in the 03:59:00 UTC block.
 * Each account claims its daily gate cycle in Postgres before sending.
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

// LGNS gate timing. The gate opens at EpochClock dayStart (16:00 UTC) + 43,140s
// = 03:59:00 UTC the next calendar day.
const LGNS_GATE_OPEN_HOUR_UTC = 3;
const LGNS_GATE_OPEN_MINUTE_UTC = 59;
const LGNS_PREPARE_LEAD_MS = Math.max(5000, Number(process.env.LGNS_GATE_PREPARE_LEAD_SECONDS || 30) * 1000);
const LGNS_FAST_POLL_LEAD_MS = Math.max(1000, Number(process.env.LGNS_GATE_FAST_POLL_LEAD_SECONDS || 4) * 1000);
const LGNS_FAST_POLL_MS = Math.max(25, Number(process.env.LGNS_GATE_FAST_POLL_MS || 100));
const LGNS_GATE_LATE_MS = 5000;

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

/** The 03:59:00 UTC LGNS gate opening on the same UTC date as `now`. */
export function lgnsGateOpenAt(now = new Date()) {
  return new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    LGNS_GATE_OPEN_HOUR_UTC,
    LGNS_GATE_OPEN_MINUTE_UTC,
    0,
    0
  ));
}

/** The next 03:59:00 UTC opening, or today's if still inside its short window. */
export function nextLgnsGateOpenAt(now = new Date()) {
  const today = lgnsGateOpenAt(now).getTime();
  if (now.getTime() <= today + LGNS_GATE_LATE_MS) return new Date(today);
  return new Date(today + 86_400_000);
}

/**
 * LGNS gate cycle key: the EpochClock day start (16:00 UTC) preceding the
 * 03:59 UTC gate opening. Using the daily 16:00 boundary means the watcher
 * fires once per gate day, not again at 04:00 UTC after the gate opens.
 */
export function currentLgnsCycleKey(now = new Date()) {
  const boundary = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 16, 0, 0, 0);
  const dayStart = now.getTime() >= boundary ? boundary : boundary - 86_400_000;
  return new Date(dayStart).toISOString();
}

function errText(err) {
  return (err?.shortMessage || err?.message || String(err)).split("\n")[0].slice(0, 200);
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

// In-memory throttle for DAI preflight-only failures (no tx was sent).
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
  let gateTimer = null;
  let gateRunning = false;
  // Wallets currently preparing/broadcasting an LGNS gate burn; DAI ticks skip
  // these so a DAI transaction cannot consume the pre-signed burn's nonce.
  const gateBusyWallets = new Set();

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

  async function recordLgnsFailure(w, cycle, message) {
    await recordWatchRun(pool, {
      userId: w.user_id,
      walletId: w.wallet_id,
      kind: "lgns",
      cycleKey: cycle,
      amountWei: w.lgns_amount,
      status: "failed",
      error: message,
    }).catch((err) => console.error(`[watcher] could not record LGNS run: ${errText(err)}`));
  }

  async function releaseLgnsClaim(walletId, cycle) {
    await clearLgnsWatchCycleClaim(pool, walletId, cycle).catch(() => {});
  }

  async function prepareLgnsForGate(w, cycle) {
    let claimed = false;
    try {
      claimed = await claimLgnsWatchCycle(pool, w.wallet_id, cycle);
    } catch (err) {
      console.error(`[watcher] wallet ${w.wallet_id}: could not claim LGNS gate cycle — ${errText(err)}`);
      return null;
    }
    if (!claimed) return null;

    gateBusyWallets.add(w.wallet_id);
    const amountWhole = formatUnits(BigInt(w.lgns_amount), LGNS_DECIMALS);
    console.log(`[watcher] wallet ${w.wallet_id} (user ${w.user_id}): preparing burnForPower(${amountWhole} LGNS) for the 03:59 UTC LGNS gate opening from ${w.address}`);

    try {
      const tx = await prepareLgnsBurnForGate(amountWhole, w);
      return { w, cycle, tx, amountWhole };
    } catch (err) {
      const message = errText(err);
      const stage = err instanceof ActionError ? err.stage : "preflight";
      gateBusyWallets.delete(w.wallet_id);
      await recordLgnsFailure(w, cycle, message);
      if (stage === "preflight") {
        await releaseLgnsClaim(w.wallet_id, cycle);
      }
      console.error(`[watcher] wallet ${w.wallet_id}: LGNS gate preparation failed (${stage}) — ${message}`);
      return null;
    }
  }

  async function dropUnsentLgns(prepared, message, { record = true } = {}) {
    for (const p of prepared) {
      gateBusyWallets.delete(p.w.wallet_id);
      await releaseLgnsClaim(p.w.wallet_id, p.cycle);
      if (record) await recordLgnsFailure(p.w, p.cycle, message);
      console.error(`[watcher] wallet ${p.w.wallet_id}: ${message}`);
    }
  }

  async function runLgnsGate(openAt) {
    if (stopped || gateRunning) return;
    gateRunning = true;
    try {
      let watchers;
      try {
        watchers = await listEnabledWatchers(pool);
      } catch (err) {
        console.error(`[watcher] could not load LGNS watchers for gate opening — ${errText(err)}`);
        return;
      }
      const cycle = currentLgnsCycleKey(new Date(openAt));
      const eligible = watchers.filter((w) => {
        if (w.lgns_enabled !== true || w.lgns_last_fired_cycle === cycle) return false;
        try {
          return BigInt(w.lgns_amount) > 0n;
        } catch {
          return false;
        }
      });
      if (!eligible.length) return;

      // Preflight + approve + pre-sign ahead of the opening.
      const prepared = [];
      let cursor = 0;
      const prepareWorker = async () => {
        while (!stopped && cursor < eligible.length) {
          const w = eligible[cursor++];
          const item = await prepareLgnsForGate(w, cycle);
          if (item) prepared.push(item);
        }
      };
      const prepareWorkers = Array.from(
        { length: Math.min(CONCURRENCY, eligible.length) },
        () => prepareWorker()
      );
      await Promise.allSettled(prepareWorkers);
      if (!prepared.length) return;

      if (stopped) {
        await dropUnsentLgns(prepared, "Watcher stopped before the LGNS gate broadcast.", { record: false });
        return;
      }
      if (Date.now() > openAt + LGNS_GATE_LATE_MS) {
        await dropUnsentLgns(prepared, "LGNS gate broadcast window was missed before sending.");
        return;
      }

      // Wait until just before the opening, then poll block timestamps rather
      // than wall-clock time so we broadcast right after the 03:58:59 block.
      const fastStart = openAt - LGNS_FAST_POLL_LEAD_MS;
      if (fastStart > Date.now()) await wait(fastStart - Date.now());
      if (stopped) {
        await dropUnsentLgns(prepared, "Watcher stopped before the LGNS gate broadcast.", { record: false });
        return;
      }

      let provider;
      try {
        provider = await getProvider();
      } catch (err) {
        await dropUnsentLgns(prepared, `LGNS gate could not reach an RPC: ${errText(err)}`);
        return;
      }

      const openSec = Math.floor(openAt / 1000);
      const deadline = Math.max(Date.now() + 5000, openAt + LGNS_GATE_LATE_MS + 10_000);
      let ready = false;
      while (!stopped && Date.now() < deadline) {
        try {
          const block = await provider.send("eth_getBlockByNumber", ["latest", false]);
          const timestamp = parseInt(block.timestamp, 16);
          if (timestamp >= openSec - 1) {
            ready = true;
            break;
          }
        } catch {
          /* transient RPC error — keep polling */
        }
        await wait(LGNS_FAST_POLL_MS);
      }

      if (!ready) {
        if (stopped) {
          await dropUnsentLgns(prepared, "Watcher stopped before the LGNS gate broadcast.", { record: false });
        } else {
          await dropUnsentLgns(prepared, "Timed out waiting for the 03:59 UTC block to open the LGNS gate.");
        }
        return;
      }

      // Broadcast every prepared wallet at once so all hit the 03:59:00 block.
      await Promise.allSettled(prepared.map(async (p) => {
        const { w, cycle: runCycle, tx, amountWhole } = p;
        console.log(`[watcher] wallet ${w.wallet_id} (user ${w.user_id}): 03:59 UTC LGNS gate open — broadcasting burnForPower(${amountWhole} LGNS) from ${w.address}`);
        try {
          const res = await sendPreparedLgnsBurn(tx);
          await recordWatchRun(pool, {
            userId: w.user_id,
            walletId: w.wallet_id,
            kind: "lgns",
            cycleKey: runCycle,
            amountWei: w.lgns_amount,
            status: "success",
            txHash: res.hash,
            approveHash: res.approveHash || null,
          }).catch((err) => console.error(`[watcher] could not record LGNS run: ${errText(err)}`));
          console.log(`[watcher] wallet ${w.wallet_id}: LGNS success ${res.hash}`);
        } catch (err) {
          const message = errText(err);
          await recordLgnsFailure(w, runCycle, message);
          console.error(`[watcher] wallet ${w.wallet_id}: LGNS failed (send) — ${message}`);
        } finally {
          gateBusyWallets.delete(w.wallet_id);
        }
      }));
    } catch (err) {
      console.error(`[watcher] LGNS gate run error — ${errText(err)}`);
    } finally {
      gateRunning = false;
    }
  }

  function scheduleLgnsGate(fromMs = Date.now()) {
    if (stopped) return;
    const now = Date.now();
    const openAt = nextLgnsGateOpenAt(new Date(fromMs)).getTime();
    const wakeAt = Math.max(now, openAt - LGNS_PREPARE_LEAD_MS);
    gateTimer = setTimeout(async () => {
      gateTimer = null;
      try {
        await runLgnsGate(openAt);
      } catch (err) {
        console.error(`[watcher] LGNS gate scheduler error — ${errText(err)}`);
      }
      // Move past today's window before asking for the next opening, so a run
      // finishing inside the late grace period doesn't immediately re-trigger.
      scheduleLgnsGate(Math.max(Date.now(), openAt + LGNS_GATE_LATE_MS + 1));
    }, Math.max(0, wakeAt - now));
  }

  async function tick() {
    if (ticking || stopped) return;
    ticking = true;
    try {
      const watchers = await listEnabledWatchers(pool);
      if (!watchers.length) return;
      const hasDai = watchers.some((w) => w.enabled === true);
      if (!hasDai) return;

      const provider = await getProvider();
      const c = contracts(provider);
      const [quotaLeft, depositsOpen] = await Promise.all([
        c.lens.daiDepositRemainingToday().catch(() => null),
        c.ledger.depositsOpen().catch(() => null),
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
          if (gateBusyWallets.has(w.wallet_id)) continue;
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

      const due = [...batches.values()];
      if (!due.length) return;

      let index = 0;
      const workers = Array.from({ length: Math.min(CONCURRENCY, due.length) }, () =>
        (async () => {
          while (index < due.length) {
            const batch = due[index++];
            for (const task of batch) {
              try {
                await fireDai(task.w, cycle, task.retryKey);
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
  scheduleLgnsGate();
  console.log(
    `[watcher] started · DAI poll ${POLL_MS}ms · LGNS gate 03:59 UTC · concurrency ${CONCURRENCY}`
  );

  return function stop() {
    stopped = true;
    clearInterval(timer);
    if (gateTimer) clearTimeout(gateTimer);
  };
}
