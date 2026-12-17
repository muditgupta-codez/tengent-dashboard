(() => {
  const $ = (id) => document.getElementById(id);
  const WATCHER_KINDS = ["dai", "lgns"];
  const WATCHERS = {
    dai: {
      label: "DAI",
      decimals: 18,
      tabId: "watch-tab-dai",
      panelId: "watch-panel-dai",
      enabledId: "watch-enabled",
      amountId: "watch-amount",
      saveId: "watch-save-btn",
      hintId: "watch-hint",
      runsId: "watch-runs",
      sub: "Polls today's shared quota every few seconds and fires participate() once per supply window (04:00 and 16:00 UTC), as soon as your amount fits.",
      watchOnly: "Watch-only wallet — import a seed phrase to enable background participation.",
      busyHint: "Saving DAI watcher settings…",
      watchingHint: (amtLabel) =>
        `Watching — the server fires ${amtLabel} once per supply window (04:00 and 16:00 UTC) as soon as the shared quota covers it.`,
      offHint: (amtLabel) => `Off. Enable and save to auto-participate ${amtLabel} each supply window.`,
      missingMsg: "Enter a DAI amount to auto-participate.",
      confirmMsg: (amtValue, addr) =>
        `Enable the DAI background watcher?\n\nIt will send participate(${amtValue} DAI) from ${addr} once per supply window (04:00 and 16:00 UTC), signed with your wallet's signing key, as soon as the quota covers it.`,
      enabledToast: "DAI background watcher enabled",
      disabledToast: "DAI background watcher disabled",
      runsHead: "Recent DAI watcher activity",
    },
    lgns: {
      label: "LGNS",
      decimals: 9,
      tabId: "watch-tab-lgns",
      panelId: "watch-panel-lgns",
      enabledId: "lgns-watch-enabled",
      amountId: "lgns-watch-amount",
      saveId: "lgns-watch-save-btn",
      hintId: "lgns-watch-hint",
      runsId: "lgns-watch-runs",
      sub: "Polls today's shared LGNS burn budget every few seconds and fires burnForPower() once per supply window (04:00 and 16:00 UTC), as soon as your amount fits.",
      watchOnly: "Watch-only wallet — import a seed phrase to enable background burns.",
      busyHint: "Saving LGNS watcher settings…",
      watchingHint: (amtLabel) =>
        `Watching — the server fires burnForPower(${amtLabel}) once per supply window (04:00 and 16:00 UTC) as soon as the shared burn budget covers your Power.`,
      offHint: (amtLabel) => `Off. Enable and save to auto-burn ${amtLabel} each supply window.`,
      missingMsg: "Enter an LGNS amount to auto-burn.",
      confirmMsg: (amtValue, addr) =>
        `Enable the LGNS background watcher?\n\nIt will send burnForPower(${amtValue} LGNS) from ${addr} once per supply window (04:00 and 16:00 UTC), signed with your wallet's signing key, as soon as the shared burn budget covers it.`,
      enabledToast: "LGNS background watcher enabled",
      disabledToast: "LGNS background watcher disabled",
      runsHead: "Recent LGNS watcher activity",
    },
  };
  const state = {
    wallets: [],
    wallet: null,
    walletId: new URLSearchParams(location.search).get("walletId") || null,
    data: null,
    watch: null,
    runs: { dai: [], lgns: [] },
    watchDirty: { dai: false, lgns: false },
    watchBusy: false,
    activeWatcher: "dai",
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

  function resetText(now = new Date()) {
    const t = now.getTime();
    const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const boundaries = [day + 4 * 3600000, day + 16 * 3600000, day + 28 * 3600000];
    const next = boundaries.find((b) => b > t) ?? boundaries[2] + 86400000;
    const diff = next - t;
    const h = Math.floor(diff / 3600000);
    const m = Math.floor((diff % 3600000) / 60000);
    const s = Math.floor((diff % 60000) / 1000);
    return `04:00 / 16:00 UTC · next in ${h}h ${m}m ${s}s`;
  }

  function tickCountdown() {
    const text = resetText();
    for (const id of ["kv-reset", "lgns-quota-reset"]) {
      const el = $(id);
      if (el) el.textContent = text;
    }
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

  function hasPositiveAmount(raw) {
    if (raw == null || raw === "") return false;
    try {
      return BigInt(raw) > 0n;
    } catch {
      return false;
    }
  }

  function normalizeWatch(raw) {
    const out = {};
    for (const kind of WATCHER_KINDS) {
      const src = raw && typeof raw === "object" && raw[kind] ? raw[kind] : {};
      out[kind] = {
        enabled: Boolean(src.enabled),
        amountWei: src.amountWei ?? null,
        lastFiredCycle: src.lastFiredCycle ?? null,
      };
    }
    return out;
  }

  function normalizeRuns(raw) {
    const out = {};
    for (const kind of WATCHER_KINDS) {
      out[kind] = raw && Array.isArray(raw[kind]) ? raw[kind] : [];
    }
    return out;
  }

  function renderWatcher(kind, wallet) {
    const cfg = WATCHERS[kind];
    const w = (state.watch && state.watch[kind]) || { enabled: false, amountWei: null };
    const cb = $(cfg.enabledId);
    const amt = $(cfg.amountId);
    const save = $(cfg.saveId);
    const canWatch = Boolean(wallet.canSign);
    const busy = state.watchBusy;
    const dirty = Boolean(state.watchDirty[kind]);
    const hasAmount = hasPositiveAmount(w.amountWei);

    cb.disabled = !canWatch || busy;
    amt.disabled = !canWatch || busy;
    save.disabled = !canWatch || busy || state.busy || !dirty;

    if (!dirty) {
      cb.checked = Boolean(w.enabled);
      amt.value = hasAmount ? plainAmount(w.amountWei, cfg.decimals) : "";
    }

    let hint = "";
    if (!canWatch) {
      hint = cfg.watchOnly;
    } else if (busy) {
      hint = cfg.busyHint;
    } else if (w.enabled) {
      const amtLabel = hasAmount ? `${amount(w.amountWei, cfg.decimals, 6)} ${cfg.label}` : "your amount";
      hint = cfg.watchingHint(amtLabel);
    } else if (dirty) {
      hint = "Unsaved changes — press Save to apply.";
    } else if (hasAmount) {
      hint = cfg.offHint(`${amount(w.amountWei, cfg.decimals, 6)} ${cfg.label}`);
    }
    setHint(cfg.hintId, hint);

    const list = $(cfg.runsId);
    list.textContent = "";
    const runs = state.runs[kind] || [];
    if (!runs.length) return;
    const head = document.createElement("div");
    head.className = "watch-runs-head";
    head.textContent = cfg.runsHead;
    list.appendChild(head);
    for (const r of runs) {
      const row = document.createElement("div");
      row.className = "run-row";
      const main = document.createElement("div");
      main.className = "run-main";
      const status = document.createElement("span");
      status.className = `run-status ${r.status}`;
      status.textContent = r.status === "success" ? "Sent" : "Failed";
      const amtEl = document.createElement("span");
      amtEl.className = "run-amount";
      amtEl.textContent = `${plainAmount(r.amountWei, cfg.decimals)} ${cfg.label}`;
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

  function renderWatchers(wallet) {
    for (const kind of WATCHER_KINDS) renderWatcher(kind, wallet);

    const cfg = WATCHERS[state.activeWatcher];
    const w = (state.watch && state.watch[state.activeWatcher]) || { enabled: false };
    const pill = $("watch-status-pill");
    if (w.enabled) {
      pill.textContent = "Watching";
      pill.className = "pill ok";
    } else {
      pill.textContent = "Off";
      pill.className = "pill";
    }
    $("watch-sub").textContent = cfg.sub;

    for (const kind of WATCHER_KINDS) {
      const c = WATCHERS[kind];
      const active = kind === state.activeWatcher;
      const tab = $(c.tabId);
      tab.classList.toggle("active", active);
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      $(c.panelId).classList.toggle("hidden", !active);
    }
  }

  function renderWalletSelect() {
    const sel = $("wallet-select");
    sel.textContent = "";
    if (state.wallets.length > 1) {
      for (const w of state.wallets) {
        const opt = document.createElement("option");
        opt.value = String(w.id);
        opt.textContent = `${shortAddr(w.address)} · ${w.canSign ? "Signing" : "Watch-only"}`;
        sel.appendChild(opt);
      }
      if (state.wallet) sel.value = String(state.wallet.id);
      sel.classList.remove("hidden");
    } else {
      sel.classList.add("hidden");
    }
  }

  function switchWallet(walletId) {
    if (!walletId || String(walletId) === String(state.wallet?.id)) return;
    state.walletId = String(walletId);
    state.watchDirty = { dai: false, lgns: false };
    const url = new URL(location.href);
    url.searchParams.set("walletId", state.walletId);
    history.replaceState(null, "", url);
    hideAlert();
    load();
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
    renderWatchers(wallet);

    const d = state.data;
    if (!d) return;
    const { network: n, wallet: w, burn: b } = d;

    // Stats
    $("stat-dai").textContent = amount(w.daiBalance, 18, 4);
    $("stat-lgns").textContent = amount(b.lgnsBalance, b.lgnsDecimals, 4);
    $("stat-active").textContent = amount(w.activePower, 18, 4);
    $("stat-queued").textContent = amount(w.queuedPowerOf, 18, 4);

    // Wallet balances beside the action controls
    $("participate-balance").textContent = amount(w.daiBalance, 18, 4);
    $("watch-dai-balance").textContent = amount(w.daiBalance, 18, 4);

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

    // LGNS quota (shared burn Power budget for this supply window)
    const lgnsLeft = b.budgetLgnsPower != null ? BigInt(b.budgetLgnsPower) : null;
    const lgnsCap = b.capLgns != null ? BigInt(b.capLgns) : null;
    const lgnsPct =
      lgnsLeft != null && lgnsCap != null && lgnsCap > 0n
        ? Number((lgnsLeft * 10000n) / lgnsCap) / 100
        : 0;
    $("lgns-quota-fill").style.width = `${Math.max(0, Math.min(100, lgnsPct)).toFixed(1)}%`;
    $("lgns-quota-left").textContent = amount(b.budgetLgnsPower, 18, 2);
    $("lgns-quota-cap").textContent = amount(b.capLgns, 18, 2);
    const lgnsBadge = $("lgns-quota-badge");
    if (lgnsLeft == null) {
      lgnsBadge.textContent = "—";
      lgnsBadge.className = "pill";
    } else if (lgnsLeft === 0n) {
      lgnsBadge.textContent = "Depleted";
      lgnsBadge.className = "pill warn";
    } else {
      lgnsBadge.textContent = "Open";
      lgnsBadge.className = "pill ok";
    }
    $("lgns-quota-queued").textContent =
      b.queuedBurnPower != null ? `${amount(b.queuedBurnPower, 18, 0)} Power` : "—";
    $("lgns-quota-rate").textContent =
      b.lgnsRate != null ? `${amount(b.lgnsRate, 18, 4)} Power / LGNS` : "—";
    $("lgns-quota-queue").textContent =
      b.burnQueueLength != null ? `${Number(b.burnQueueLength).toLocaleString("en-US")} entries` : "—";
    $("lgns-quota-reset").textContent = resetText();
    $("lgns-quota-block").textContent = n.block != null ? Number(n.block).toLocaleString("en-US") : "—";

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
    $("watch-lgns-balance").textContent = amount(b.lgnsBalance, b.lgnsDecimals, 4);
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
      lgnsMsg = "Today's LGNS burn budget is exhausted — wait for the next supply window (04:00 or 16:00 UTC).";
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

    // Linked wallets card
    $("wallet-count").textContent = `${state.wallets.length} linked`;
    const list = $("wallets-list");
    list.textContent = "";
    for (const w of state.wallets) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = `wallet-item${String(w.id) === String(wallet.id) ? " active" : ""}`;
      item.setAttribute("aria-pressed", String(String(w.id) === String(wallet.id)));

      const main = document.createElement("span");
      main.className = "wallet-item-main";
      const addr = document.createElement("span");
      addr.className = "wallet-address mono";
      addr.textContent = w.address;
      const meta = document.createElement("span");
      meta.className = "wallet-item-meta";
      meta.textContent = w.createdAt
        ? `Linked ${new Date(w.createdAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}`
        : "";
      main.append(addr, meta);

      const pill = document.createElement("span");
      pill.className = `pill ${w.canSign ? "ok" : "warn"}`;
      pill.textContent = w.canSign ? "Signing wallet" : "Watch-only";
      item.append(main, pill);
      if (String(w.id) === String(wallet.id)) {
        const viewing = document.createElement("span");
        viewing.className = "pill info";
        viewing.textContent = "Viewing";
        item.appendChild(viewing);
      }
      item.addEventListener("click", () => switchWallet(w.id));
      list.appendChild(item);
    }
  }

  async function load({ manual = false } = {}) {
    try {
      const query = state.walletId ? `?walletId=${encodeURIComponent(state.walletId)}` : "";
      const j = await api(`/api/dashboard${query}`);
      if (j.user?.email) {
        $("user-email").textContent = j.user.email;
        $("user-avatar").textContent = j.user.email.charAt(0).toUpperCase();
      }
      state.wallets = Array.isArray(j.wallets) ? j.wallets : j.wallet ? [j.wallet] : [];
      state.wallet = j.wallet;
      state.walletId = j.wallet?.id ?? null;
      state.data = j.data;
      if (j.wallet) {
        state.watch = normalizeWatch(j.watch);
        state.runs = normalizeRuns(j.runs);
      } else {
        state.watch = normalizeWatch(null);
        state.runs = normalizeRuns(null);
        state.watchDirty = { dai: false, lgns: false };
      }
      state.loaded = true;
      renderWalletSelect();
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
      { amount: val, walletId: state.wallet.id },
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
      { kind: "lgns", amount: val, walletId: state.wallet.id },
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
      { kind: "ailgns", amount: val, walletId: state.wallet.id },
      `Burn ${val} AiLGNS from ${shortAddr(state.wallet.address)} for Power?\n\nThis is signed with the wallet's signing key.`,
      $("ailgns-btn")
    );
    if (ok) input.value = "";
  });

  for (const kind of WATCHER_KINDS) {
    const cfg = WATCHERS[kind];

    $(cfg.tabId).addEventListener("click", () => {
      if (state.activeWatcher === kind) return;
      state.activeWatcher = kind;
      render();
    });

    $(cfg.enabledId).addEventListener("change", () => {
      state.watchDirty[kind] = true;
      render();
    });

    $(cfg.amountId).addEventListener("input", () => {
      state.watchDirty[kind] = true;
      render();
    });

    $(cfg.saveId).addEventListener("click", async () => {
      if (state.watchBusy || state.busy || !state.wallet?.canSign) return;
      const enabled = $(cfg.enabledId).checked;
      const amountVal = $(cfg.amountId).value.trim();
      if (enabled && !amountVal) return showAlert(cfg.missingMsg);
      if (enabled) {
        const ok = confirm(cfg.confirmMsg(amountVal, shortAddr(state.wallet.address)));
        if (!ok) return;
      }
      state.watchBusy = true;
      render();
      try {
        const j = await api("/api/watch", {
          method: "PUT",
          body: JSON.stringify({ kind, enabled, amount: amountVal, walletId: state.wallet.id }),
        });
        state.watch = normalizeWatch(j.watch);
        state.watchDirty[kind] = false;
        hideAlert();
        const saved = state.watch[kind];
        toast(saved?.enabled ? cfg.enabledToast : cfg.disabledToast, "success");
        await load();
      } catch (err) {
        showAlert(err.message);
        toast(err.message, "error");
      } finally {
        state.watchBusy = false;
        render();
      }
    });
  }

  $("logout-btn").addEventListener("click", async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch {
      /* ignore */
    }
    location.href = "/login";
  });

  $("refresh-btn").addEventListener("click", () => load({ manual: true }));
  $("wallet-select").addEventListener("change", (event) => switchWallet(event.target.value));

  load();
  tickCountdown();
  setInterval(tickCountdown, 1000);
  setInterval(() => {
    if (!document.hidden && !state.busy && !state.watchBusy) load();
  }, 20000);
})();
