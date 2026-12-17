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

  const tabKey = $("tab-key");
  const tabWatch = $("tab-watch");
  const panelKey = $("panel-key");
  const panelWatch = $("panel-watch");

  function selectTab(which) {
    const key = which === "key";
    tabKey.classList.toggle("active", key);
    tabWatch.classList.toggle("active", !key);
    tabKey.setAttribute("aria-selected", String(key));
    tabWatch.setAttribute("aria-selected", String(!key));
    panelKey.classList.toggle("hidden", !key);
    panelWatch.classList.toggle("hidden", key);
  }
  tabKey.addEventListener("click", () => selectTab("key"));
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
      kind.textContent = me.wallet.canSign ? "Signing key" : "Watch-only";
      kind.className = `pill ${me.wallet.canSign ? "ok" : "warn"}`;
      $("existing-address").textContent = me.wallet.address;
    } else {
      $("existing-wallet").style.display = "none";
      $("import-card").classList.remove("hidden");
    }
  }

  $("remove-existing").addEventListener("click", async () => {
    if (!confirm("Remove the linked wallet from this account?\n\nIf a private key was imported, it will be permanently deleted from the database.")) return;
    try {
      await api("/api/wallet", { method: "DELETE" });
      location.reload();
    } catch (err) {
      const alertEl = $("wallet-alert");
      alertEl.textContent = err.message;
      alertEl.classList.remove("hidden");
    }
  });

  $("key-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const errEl = $("key-error");
    errEl.classList.add("hidden");
    const privateKey = $("private-key").value.trim();
    if (!privateKey) return showErrorEl(errEl, "Enter the private key.");
    if (!confirm("Store this private key encrypted on the server so this account can sign transactions?\n\nOnly do this with a dedicated wallet, never your main wallet.")) return;

    const btn = $("key-submit");
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Linking…";
    try {
      await api("/api/wallet", {
        method: "POST",
        body: JSON.stringify({ kind: "key", privateKey }),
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
