(() => {
  const $ = (id) => document.getElementById(id);
  const state = {
    wallet: null,
    data: null,
    watch: null,
    runs: [],
    watchDirty: false,
    watchBusy: false,
    busy: false,
    loaded: false,
  };

  /** Format a raw integer amount with explicit en-US digit grouping. */
  function amount(raw, decimals, maxFrac = 4) {
    if (raw == null) return "—";
    const s = BigInt(raw).toString();
    if (decimals === 0) return s;
    const padded = s.padStart(decimals + 1, "0");
    const intPart = padded.slice(0, padded.length - decimals).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    const rawFrac = padded.slice(padded.length - decimals);
    let frac = rawFrac.slice(0, maxFrac).replace(/0+$/, "");
    if (!frac && /[1-9]/.test(rawFrac)) {
      // Too small for maxFrac — show significant digits instead of a misleading "0".
      const trimmed = rawFrac.replace(/0+$/, "");
      const leadingZeros = rawFrac.match(/^0*/)[0].length;
      frac = trimmed.slice(0, Math.min(trimmed.length, leadingZeros + 4)).replace(/0+$/, "");
    }
    return frac ? `${intPart}.${frac}` : intPart;
  }

  function shortAddr(a) {
    if (!a) return "—";
    return `${a.slice(0, 6)}…${a.slice(-4)}`;
  }

  /** Raw integer wei as a plain decimal string (no grouping) for inputs. */
  function plainAmount(raw, decimals = 18) {
    if (raw == null) return "";
    const s = BigInt(raw).toString();
    const padded = s.padStart(decimals + 1, "0");
    const intPart = padded.slice(0, padded.length - decimals);
    const frac = padded.slice(padded.length - decimals).replace(/0+$/, "");
    return frac ? `${intPart}.${frac}` : intPart;
  }

  function showAlert(message) {
    const el = $("alert");
    el.className = "alert error";
    el.textContent = message;
    el.classList.remove("hidden");
  }

  function hideAlert() {
    $("alert").classList.add("hidden");
  }

  function showTxAlert(message, url) {
    const el = $("alert");
    el.className = "alert ok";
    el.textContent = message + " ";
    if (url) {
      const a = document.createElement("a");
      a.href = url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = "View transaction ↗";
      el.appendChild(a);
    }
    el.classList.remove("hidden");
  }

  function toast(message, type = "success") {
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = message;
    $("toasts").appendChild(el);
    setTimeout(() => el.remove(), 5000);
  }

  async function api(path, options = {}) {
    const res = await fetch(path, {
      ...options,
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) {
      location.href = "/login";
      throw new Error("Your session expired. Sign in again.");
    }
    if (!res.ok) throw new Error(body.error || `Request failed (${res.status}).`);
    return body;
  }

  function resetText() {
    const now = new Date();
    const reset = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 16, 0, 0);
    const t = now.getTime();
    if (t >= reset && t < reset + 3600000) return "window open (can lag ~45 min)";
    const next = t < reset ? reset : reset + 86400000;
    const diff = next - t;
    const h = Math.floor(diff / 3600000);
    const m = Math.floor((diff % 3600000) / 60000);
    return `16:00 UTC · in ${h}h ${m}m`;
  }

  function setHint(id, message) {
    const el = $(id);
    if (!message) {
      el.classList.add("hidden");
      return;
    }
    el.textContent = message;
    el.className = "hint";
    el.classList.remove("hidden");
  }

  function renderWatch(wallet) {
    const w = state.watch || { enabled: false, amountWei: null };
    const pill = $("watch-status-pill");
    if (w.enabled) {
      pill.textContent = "Watching";
      pill.className = "pill ok";
    } else {
      pill.textContent = "Off";
      pill.className = "pill";
    }

    const cb = $("watch-enabled");
    const amt = $("watch-amount");
    const save = $("watch-save-btn");
    const canWatch = Boolean(wallet.canSign);
    cb.disabled = !canWatch || state.watchBusy;
    amt.disabled = !canWatch || state.watchBusy;
    save.disabled = !canWatch || state.watchBusy || !state.watchDirty;

    if (!state.watchDirty) {
      cb.checked = Boolean(w.enabled);
      amt.value = w.amountWei && BigInt(w.amountWei) > 0n ? plainAmount(w.amountWei, 18) : "";
    }

    let hint = "";
    if (!canWatch) {
      hint = "Watch-only wallet — import a seed phrase to enable background participation.";
    } else if (state.watchBusy) {
      hint = "Saving watcher settings…";
    } else if (w.enabled) {
      const amtLabel = w.amountWei && BigInt(w.amountWei) > 0n ? `${amount(w.amountWei, 18, 6)} DAI` : "your amount";
      hint = `Watching — the server fires ${amtLabel} once per settlement day as soon as the shared quota covers it.`;
    } else if (state.watchDirty) {
      hint = "Unsaved changes — press Save to apply.";
    } else if (w.amountWei && BigInt(w.amountWei) > 0n) {
      hint = `Off. Enable and save to auto-participate ${amount(w.amountWei, 18, 6)} DAI each settlement day.`;
    }
    setHint("watch-hint", hint);

    const list = $("watch-runs");
    list.textContent = "";
    if (!state.runs.length) return;
    const head = document.createElement("div");
    head.className = "watch-runs-head";
    head.textContent = "Recent watcher activity";
    list.appendChild(head);
    for (const r of state.runs) {
      const row = document.createElement("div");
      row.className = "run-row";
      const main = document.createElement("div");
      main.className = "run-main";
      const status = document.createElement("span");
      status.className = `run-status ${r.status}`;
      status.textContent = r.status === "success" ? "Sent" : "Failed";
      const amtEl = document.createElement("span");
      amtEl.className = "run-amount";
      amtEl.textContent = `${plainAmount(r.amountWei, 18)} DAI`;
      main.append(status, amtEl);
      const when = document.createElement("span");
      when.className = "run-when";
      when.textContent = new Date(r.createdAt).toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
      row.append(main, when);
      if (r.error) {
        const err = document.createElement("div");
        err.className = "run-error";
        err.textContent = r.error;
        row.appendChild(err);
      }
      if (r.txUrl) {
        const link = document.createElement("a");
        link.className = "run-link";
        link.href = r.txUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = "View tx ↗";
        row.appendChild(link);
      }
      list.appendChild(row);
    }
  }

  function render() {
    const wallet = state.wallet;
    const chip = $("wallet-chip");

    if (!wallet) {
      chip.classList.add("hidden");
      $("empty-state").classList.remove("hidden");
      $("dashboard-content").classList.add("hidden");
      return;
    }

    $("empty-state").classList.add("hidden");
    $("dashboard-content").classList.remove("hidden");
    chip.classList.remove("hidden");
    $("wallet-chip-addr").textContent = shortAddr(wallet.address);
    $("wallet-chip-dot").className = `dot ${wallet.canSign ? "ok" : "warn"}`;
    renderWatch(wallet);

    const d = state.data;
    if (!d) return;
    const { network: n, wallet: w, burn: b } = d;

    // Stats
    $("stat-dai").textContent = amount(w.daiBalance, 18, 4);
    $("stat-active").textContent = amount(w.activePower, 18, 4);
    $("stat-pending").textContent = amount(w.pendingPower, 18, 4);
    $("stat-queued").textContent = amount(w.queuedPowerOf, 18, 4);

    // Quota
    const left = n.quotaLeft != null ? BigInt(n.quotaLeft) : null;
    const cap = n.quotaCap != null ? BigInt(n.quotaCap) : null;
    const pct = left != null && cap != null && cap > 0n ? Number((left * 10000n) / cap) / 100 : 0;
    $("quota-fill").style.width = `${Math.max(0, Math.min(100, pct)).toFixed(1)}%`;
    $("quota-left").textContent = amount(n.quotaLeft, 18, 2);
    $("quota-cap").textContent = amount(n.quotaCap, 18, 2);
    const badge = $("quota-badge");
    if (n.depositsOpen === false) {
      badge.textContent = "Closed";
      badge.className = "pill bad";
    } else if (left != null && left === 0n) {
      badge.textContent = "Depleted";
      badge.className = "pill warn";
    } else {
      badge.textContent = "Open";
      badge.className = "pill ok";
    }
    $("kv-queued-ahead").textContent =
      n.queuedDaiPower != null ? `${amount(n.queuedDaiPower, 18, 0)} Power` : "—";
    $("kv-rate").textContent = n.powerRateBps != null ? `${(Number(n.powerRateBps) / 10000).toFixed(2)}x` : "—";
    $("kv-deposits").textContent = n.depositsOpen === false ? "Closed" : n.depositsOpen === true ? "Open" : "—";
    $("kv-reset").textContent = resetText();
    $("kv-block").textContent = n.block != null ? Number(n.block).toLocaleString("en-US") : "—";

    // DAI participation
    const partBtn = $("participate-btn");
    if (!wallet.canSign) {
      partBtn.disabled = true;
      setHint("participate-hint", "Watch-only wallet — import a seed phrase to sign transactions.");
    } else if (n.depositsOpen === false) {
      partBtn.disabled = true;
      setHint("participate-hint", "Deposits are closed on the contract right now.");
    } else {
      partBtn.disabled = false;
      setHint("participate-hint", "");
    }

    // LGNS
    $("burn-lgns-balance").textContent = amount(b.lgnsBalance, b.lgnsDecimals, 4);
    $("burn-lgns-rate").textContent = b.lgnsRate != null ? `${amount(b.lgnsRate, 18, 4)} Power / LGNS` : "—";
    $("burn-lgns-min").textContent =
      b.minLgns != null ? `${amount(b.minLgns, b.lgnsDecimals, 2)} LGNS` : "—";
    $("burn-lgns-budget").textContent =
      b.budgetLgnsPower != null ? `${amount(b.budgetLgnsPower, 18, 0)} Power` : "—";

    const stakeKnown = b.minimumStake != null && b.stakeOf != null;
    const stakeOk = stakeKnown ? BigInt(b.stakeOf) >= BigInt(b.minimumStake) : null;
    const gatePill = $("lgns-gate-pill");
    if (stakeOk === null) {
      gatePill.textContent = "—";
      gatePill.className = "pill";
    } else if (stakeOk) {
      gatePill.textContent = "Stake ok";
      gatePill.className = "pill ok";
    } else {
      gatePill.textContent = "Stake required";
      gatePill.className = "pill warn";
    }
    $("burn-lgns-stake").textContent = stakeKnown
      ? `${amount(b.minimumStake, b.lgnsDecimals, 0)} LGNS · yours ${amount(b.stakeOf, b.lgnsDecimals, 0)}`
      : "—";

    const lgnsBtn = $("lgns-btn");
    let lgnsDisable = false;
    let lgnsMsg = "";
    if (!wallet.canSign) {
      lgnsDisable = true;
      lgnsMsg = "Watch-only wallet — import a seed phrase to sign transactions.";
    } else if (stakeOk === false) {
      lgnsDisable = true;
      lgnsMsg = `Burning LGNS requires at least ${amount(b.minimumStake, b.lgnsDecimals, 0)} LGNS staked in the dApp (yours: ${amount(b.stakeOf, b.lgnsDecimals, 0)}).`;
    } else if (b.lgnsRate != null && BigInt(b.lgnsRate) === 0n) {
      lgnsDisable = true;
      lgnsMsg = "LGNS Power rate reads 0 right now.";
    } else if (b.budgetLgnsPower != null && BigInt(b.budgetLgnsPower) === 0n) {
      lgnsDisable = true;
      lgnsMsg = "Today's LGNS burn budget is exhausted — wait for the daily settlement.";
    }
    lgnsBtn.disabled = lgnsDisable;
    setHint("lgns-hint", lgnsMsg);

    // AiLGNS
    const aiRateZero = b.ailgnsRate != null && BigInt(b.ailgnsRate) === 0n;
    $("burn-ailgns-balance").textContent = amount(b.ailgnsBalance, b.ailgnsDecimals, 4);
    $("burn-ailgns-rate").textContent =
      b.ailgnsRate != null ? `${amount(b.ailgnsRate, 18, 4)} Power / AiLGNS` : "—";
    $("burn-ailgns-min").textContent =
      b.minAilgns != null ? `${amount(b.minAilgns, b.ailgnsDecimals, 2)} AiLGNS` : "—";
    $("burn-ailgns-budget").textContent =
      b.budgetAilgnsPower != null ? `${amount(b.budgetAilgnsPower, 18, 0)} Power` : "—";
    $("burn-queue").textContent =
      b.queuedBurnPower != null
        ? `${amount(b.queuedBurnPower, 18, 0)} Power · ${b.burnQueueLength ?? "—"} entries`
        : "—";

    const aiPill = $("ailgns-rate-pill");
    if (b.ailgnsRate == null) {
      aiPill.textContent = "—";
      aiPill.className = "pill";
    } else if (aiRateZero) {
      aiPill.textContent = "Rate 0";
      aiPill.className = "pill warn";
    } else {
      aiPill.textContent = "Active";
      aiPill.className = "pill ok";
    }

    const aiBtn = $("ailgns-btn");
    let aiDisable = false;
    let aiMsg = "";
    if (!wallet.canSign) {
      aiDisable = true;
      aiMsg = "Watch-only wallet — import a seed phrase to sign transactions.";
    } else if (aiRateZero) {
      aiDisable = true;
      aiMsg = "AiLGNS Power rate is 0 right now — a burn would credit no Power.";
    } else if (b.budgetAilgnsPower != null && BigInt(b.budgetAilgnsPower) === 0n) {
      aiDisable = true;
      aiMsg = "Today's AiLGNS burn budget is exhausted — wait for the daily settlement.";
    }
    aiBtn.disabled = aiDisable;
    setHint("ailgns-hint", aiMsg);

    // Wallet card
    $("wallet-address").textContent = wallet.address;
    const kindPill = $("wallet-kind");
    kindPill.textContent = wallet.canSign ? "Signing wallet" : "Watch-only";
    kindPill.className = `pill ${wallet.canSign ? "ok" : "warn"}`;
    $("wallet-created").textContent = wallet.createdAt
      ? `Linked ${new Date(wallet.createdAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}`
      : "";
  }

  async function load({ manual = false } = {}) {
    try {
      const j = await api("/api/dashboard");
      if (j.user?.email) {
        $("user-email").textContent = j.user.email;
        $("user-avatar").textContent = j.user.email.charAt(0).toUpperCase();
      }
      state.wallet = j.wallet;
      state.data = j.data;
      if (j.wallet) {
        state.watch =
          j.watch && typeof j.watch === "object"
            ? j.watch
            : { enabled: false, amountWei: null, lastFiredCycle: null };
        state.runs = Array.isArray(j.runs) ? j.runs : [];
      } else {
        state.watch = null;
        state.runs = [];
        state.watchDirty = false;
      }
      state.loaded = true;
      render();
      if (manual) toast("State refreshed", "success");
    } catch (err) {
      if (manual || !state.loaded) showAlert(err.message);
      if (manual) toast(err.message, "error");
    }
  }

  const BUTTON_IDS = ["participate-btn", "lgns-btn", "ailgns-btn"];
  const LABELS = new Map(BUTTON_IDS.map((id) => [$(id), $(id).textContent]));

  async function runAction(url, payload, confirmMessage, button) {
    if (state.busy) return false;
    if (!confirm(confirmMessage)) return false;
    state.busy = true;
    hideAlert();
    const buttons = BUTTON_IDS.map((id) => $(id));
    for (const b of buttons) b.disabled = true;
    button.textContent = "Working…";

    try {
      const res = await api(url, { method: "POST", body: JSON.stringify(payload) });
      showTxAlert(`Transaction confirmed in block ${res.block ?? "?"}.`, res.explorerUrl);
      toast("Transaction confirmed", "success");
      await load();
      return true;
    } catch (err) {
      showAlert(err.message);
      toast(err.message, "error");
      return false;
    } finally {
      state.busy = false;
      button.textContent = LABELS.get(button);
      if (state.loaded) render();
    }
  }

  $("participate-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!state.wallet?.canSign || state.busy) return;
    const input = $("participate-amount");
    const val = input.value.trim();
    if (!val) return showAlert("Enter a DAI amount first.");
    const ok = await runAction(
      "/api/actions/participate",
      { amount: val },
      `Send participate(${val} DAI) from ${shortAddr(state.wallet.address)}?\n\nThis is signed with the wallet's signing key and spends DAI.`,
      $("participate-btn")
    );
    if (ok) input.value = "";
  });

  $("lgns-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!state.wallet?.canSign || state.busy) return;
    const input = $("lgns-amount");
    const val = input.value.trim();
    if (!val) return showAlert("Enter an LGNS amount first.");
    const ok = await runAction(
      "/api/actions/burn",
      { kind: "lgns", amount: val },
      `Burn ${val} LGNS from ${shortAddr(state.wallet.address)} for Power?\n\nThis is signed with the wallet's signing key.`,
      $("lgns-btn")
    );
    if (ok) input.value = "";
  });

  $("ailgns-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!state.wallet?.canSign || state.busy) return;
    const input = $("ailgns-amount");
    const val = input.value.trim();
    if (!val) return showAlert("Enter an AiLGNS amount first.");
    const ok = await runAction(
      "/api/actions/burn",
      { kind: "ailgns", amount: val },
      `Burn ${val} AiLGNS from ${shortAddr(state.wallet.address)} for Power?\n\nThis is signed with the wallet's signing key.`,
      $("ailgns-btn")
    );
    if (ok) input.value = "";
  });

  $("watch-enabled").addEventListener("change", () => {
    state.watchDirty = true;
    render();
  });

  $("watch-amount").addEventListener("input", () => {
    state.watchDirty = true;
    render();
  });

  $("watch-save-btn").addEventListener("click", async () => {
    if (state.watchBusy || state.busy || !state.wallet?.canSign) return;
    const enabled = $("watch-enabled").checked;
    const amountVal = $("watch-amount").value.trim();
    if (enabled && !amountVal) return showAlert("Enter a DAI amount to auto-participate.");
    if (enabled) {
      const ok = confirm(
        `Enable the background watcher?\n\nIt will send participate(${amountVal} DAI) from ${shortAddr(state.wallet.address)} once per settlement day (16:00 UTC), signed with your wallet's signing key, as soon as the quota covers it.`
      );
      if (!ok) return;
    }
    state.watchBusy = true;
    render();
    try {
      const j = await api("/api/watch", {
        method: "PUT",
        body: JSON.stringify({ enabled, amount: amountVal }),
      });
      state.watch = j.watch;
      state.watchDirty = false;
      hideAlert();
      toast(j.watch.enabled ? "Background watcher enabled" : "Background watcher disabled", "success");
      await load();
    } catch (err) {
      showAlert(err.message);
      toast(err.message, "error");
    } finally {
      state.watchBusy = false;
      render();
    }
  });

  $("remove-wallet-btn").addEventListener("click", async () => {
    if (state.busy) return;
    if (!confirm("Remove the linked wallet from this account?\n\nThe stored signing key (if any) will be permanently deleted from the database.")) return;
    try {
      await api("/api/wallet", { method: "DELETE" });
      state.wallet = null;
      state.data = null;
      hideAlert();
      toast("Wallet removed", "success");
      await load();
    } catch (err) {
      showAlert(err.message);
      toast(err.message, "error");
    }
  });

  $("logout-btn").addEventListener("click", async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch {
      /* ignore */
    }
    location.href = "/login";
  });

  $("refresh-btn").addEventListener("click", () => load({ manual: true }));

  load();
  setInterval(() => {
    if (!document.hidden && !state.busy && !state.watchBusy) load();
  }, 20000);
})();
