(() => {
  const $ = (id) => document.getElementById(id);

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

  function shortAddr(a) {
    if (!a) return "—";
    return `${a.slice(0, 6)}…${a.slice(-4)}`;
  }

  function showErrorEl(el, message) {
    el.textContent = message;
    el.classList.remove("hidden");
  }

  const tabSeed = $("tab-seed");
  const tabWatch = $("tab-watch");
  const panelSeed = $("panel-seed");
  const panelWatch = $("panel-watch");

  function selectTab(which) {
    const seed = which === "seed";
    tabSeed.classList.toggle("active", seed);
    tabWatch.classList.toggle("active", !seed);
    tabSeed.setAttribute("aria-selected", String(seed));
    tabWatch.setAttribute("aria-selected", String(!seed));
    panelSeed.classList.toggle("hidden", !seed);
    panelWatch.classList.toggle("hidden", seed);
  }
  tabSeed.addEventListener("click", () => selectTab("seed"));
  tabWatch.addEventListener("click", () => selectTab("watch"));

  async function loadExisting() {
    let me;
    try {
      me = await api("/api/me");
    } catch {
      return;
    }
    if (me.wallet) {
      $("existing-wallet").style.display = "";
      $("import-card").classList.add("hidden");
      const kind = $("existing-kind");
      kind.textContent = me.wallet.canSign ? "Signing wallet" : "Watch-only";
      kind.className = `pill ${me.wallet.canSign ? "ok" : "warn"}`;
      $("existing-address").textContent = me.wallet.address;
    } else {
      $("existing-wallet").style.display = "none";
      $("import-card").classList.remove("hidden");
    }
  }

  $("remove-existing").addEventListener("click", async () => {
    if (!confirm("Remove the linked wallet from this account?\n\nThe stored signing key (if any) will be permanently deleted from the database.")) return;
    try {
      await api("/api/wallet", { method: "DELETE" });
      location.reload();
    } catch (err) {
      const alertEl = $("wallet-alert");
      alertEl.textContent = err.message;
      alertEl.classList.remove("hidden");
    }
  });

  $("seed-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const errEl = $("seed-error");
    errEl.classList.add("hidden");
    const seedPhrase = $("seed-phrase").value.trim();
    if (!seedPhrase) return showErrorEl(errEl, "Enter your seed phrase.");
    if (!confirm("Derive the first EVM account (m/44'/60'/0'/0/0) from this seed phrase and store its signing key encrypted on the server?\n\nThe seed phrase itself is not stored. Only do this with a dedicated wallet, never your main wallet.")) return;

    const btn = $("seed-submit");
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Linking…";
    try {
      await api("/api/wallet", {
        method: "POST",
        body: JSON.stringify({ kind: "seed", seedPhrase }),
      });
      location.href = "/";
    } catch (err) {
      showErrorEl(errEl, err.message);
      btn.disabled = false;
      btn.textContent = original;
    }
  });

  $("watch-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const errEl = $("watch-error");
    errEl.classList.add("hidden");
    const address = $("watch-address").value.trim();
    if (!address) return showErrorEl(errEl, "Enter a wallet address.");

    const btn = $("watch-submit");
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Linking…";
    try {
      await api("/api/wallet", {
        method: "POST",
        body: JSON.stringify({ kind: "watch", address }),
      });
      location.href = "/";
    } catch (err) {
      showErrorEl(errEl, err.message);
      btn.disabled = false;
      btn.textContent = original;
    }
  });

  loadExisting();
})();
