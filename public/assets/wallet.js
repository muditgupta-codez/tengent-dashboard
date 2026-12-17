(() => {
  const $ = (id) => document.getElementById(id);
  const SEED_LENGTHS = [12, 15, 18, 21, 24];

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

  // ─── Per-word seed phrase input ─────────────────────────────────────────────

  let seedLength = 12;
  const seedGrid = $("seed-grid");
  const seedInputs = [];
  const seedLengthButtons = Array.from(document.querySelectorAll(".seed-len"));

  function renderSeedGrid(length, values = []) {
    seedLength = length;
    seedGrid.textContent = "";
    seedInputs.length = 0;
    seedLengthButtons.forEach((btn) => {
      const active = Number(btn.dataset.length) === length;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    });

    for (let i = 0; i < length; i++) {
      const wrap = document.createElement("div");
      wrap.className = "seed-word";

      const num = document.createElement("span");
      num.className = "seed-num";
      num.setAttribute("aria-hidden", "true");
      num.textContent = String(i + 1);

      const input = document.createElement("input");
      input.className = "input mono seed-input";
      input.type = "text";
      input.autocomplete = "off";
      input.spellcheck = false;
      input.autocapitalize = "none";
      input.setAttribute("autocorrect", "off");
      input.setAttribute("aria-label", `Word ${i + 1}`);
      input.maxLength = 20;
      input.value = values[i] || "";
      input.addEventListener("input", onSeedInput);
      input.addEventListener("keydown", onSeedKeydown);
      input.addEventListener("paste", onSeedPaste);

      wrap.append(num, input);
      seedGrid.appendChild(wrap);
      seedInputs.push(input);
    }
  }

  function currentSeedValues() {
    return seedInputs.map((input) => input.value.trim());
  }

  function hideSeedError() {
    $("seed-error").classList.add("hidden");
  }

  function fillSeedWords(words, start = 0) {
    let s = start;
    if (s + words.length > seedInputs.length) {
      s = Math.max(0, seedInputs.length - words.length);
    }
    words.forEach((word, i) => {
      const target = seedInputs[s + i];
      if (target) {
        target.value = word;
        target.classList.remove("missing");
      }
    });
    const nextIndex = Math.min(s + words.length, seedInputs.length - 1);
    const next = seedInputs[nextIndex];
    if (next) {
      next.focus();
      if (s + words.length >= seedInputs.length) {
        const len = next.value.length;
        next.setSelectionRange(len, len);
      }
    }
  }

  function onSeedInput(event) {
    const input = event.target;
    const index = seedInputs.indexOf(input);
    input.classList.remove("missing");
    hideSeedError();
    const raw = input.value;
    if (/\s/.test(raw)) {
      const words = raw.toLowerCase().split(/\s+/).filter(Boolean);
      if (words.length) {
        fillSeedWords(words, index);
      } else {
        input.value = "";
      }
      return;
    }
    const lowered = raw.toLowerCase();
    if (lowered !== raw) input.value = lowered;
  }

  function onSeedKeydown(event) {
    const index = seedInputs.indexOf(event.target);
    if (index < 0) return;
    if (event.key === " ") {
      event.preventDefault();
      if (event.target.value.trim() && index < seedInputs.length - 1) {
        seedInputs[index + 1].focus();
      }
    } else if (event.key === "Enter") {
      if (index < seedInputs.length - 1) {
        event.preventDefault();
        seedInputs[index + 1].focus();
      }
    } else if (event.key === "Backspace" && event.target.value === "" && index > 0) {
      const prev = seedInputs[index - 1];
      prev.focus();
      prev.setSelectionRange(prev.value.length, prev.value.length);
    }
  }

  function onSeedPaste(event) {
    const clip = event.clipboardData || window.clipboardData;
    const text = clip ? clip.getData("text") : "";
    const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length <= 1) return;
    event.preventDefault();
    hideSeedError();
    const index = seedInputs.indexOf(event.target);
    if (words.length !== seedLength && SEED_LENGTHS.includes(words.length)) {
      renderSeedGrid(words.length);
      fillSeedWords(words, 0);
      return;
    }
    const start = index >= 0 && words.length <= seedInputs.length - index ? index : 0;
    fillSeedWords(words, start);
  }

  seedLengthButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      const length = Number(btn.dataset.length);
      if (!SEED_LENGTHS.includes(length) || length === seedLength) return;
      const values = currentSeedValues();
      renderSeedGrid(length, values);
      hideSeedError();
      const firstEmpty = seedInputs.findIndex((input) => !input.value.trim());
      seedInputs[firstEmpty >= 0 ? firstEmpty : seedInputs.length - 1].focus();
    });
  });

  renderSeedGrid(12);

  // ─── Account / wallet linking ───────────────────────────────────────────────

  async function loadExisting() {
    let me;
    try {
      me = await api("/api/me");
    } catch {
      return;
    }
    const wallets = Array.isArray(me.wallets) ? me.wallets : me.wallet ? [me.wallet] : [];
    const slots = me.slots || { available: wallets.length ? 0 : 1, treasury: "0x54Ac347c0ec8E53B84Fa1f13B975897373DF65A1" };

    const list = $("wallets-list");
    list.textContent = "";
    if (wallets.length) {
      $("wallets-card").style.display = "";
      $("wallet-count").textContent = `${wallets.length} linked`;
      for (const w of wallets) {
        const item = document.createElement("div");
        item.className = "wallet-item";
        item.style.cursor = "default";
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
        list.appendChild(item);
      }
    } else {
      $("wallets-card").style.display = "none";
    }

    const importCard = $("import-card");
    const walletsCard = $("wallets-card");
    const paymentCard = $("payment-card");
    if (slots.available > 0) {
      importCard.classList.remove("hidden");
      paymentCard.style.display = "none";
      walletsCard.classList.remove("flush-bottom");
      paymentCard.classList.remove("flush-top");
      $("import-title").textContent = wallets.length ? "Add another wallet" : "Link a wallet";
      $("import-sub").textContent = wallets.length
        ? `You have ${slots.available} additional wallet slot${slots.available === 1 ? "" : "s"} ready.`
        : "Track balances and run automation for this wallet from your dashboard.";
    } else {
      importCard.classList.add("hidden");
      paymentCard.style.display = "";
      walletsCard.classList.add("flush-bottom");
      paymentCard.classList.add("flush-top");
      if (slots.treasury) $("pay-address").textContent = slots.treasury;
    }
  }

  $("copy-pay-address").addEventListener("click", async () => {
    const address = $("pay-address").textContent.trim();
    try {
      await navigator.clipboard.writeText(address);
      const btn = $("copy-pay-address");
      const original = btn.textContent;
      btn.textContent = "Copied";
      setTimeout(() => (btn.textContent = original), 1600);
    } catch {
      const alertEl = $("wallet-alert");
      alertEl.className = "alert error";
      alertEl.textContent = "Could not copy automatically — select the address and copy it manually.";
      alertEl.classList.remove("hidden");
    }
  });

  $("payment-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const errEl = $("payment-error");
    errEl.classList.add("hidden");
    const txHash = $("payment-tx").value.trim();
    if (!txHash) return showErrorEl(errEl, "Enter the payment transaction hash.");
    const btn = $("payment-submit");
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Verifying…";
    try {
      await api("/api/wallet/payments", {
        method: "POST",
        body: JSON.stringify({ txHash }),
      });
      $("payment-tx").value = "";
      await loadExisting();
      const alertEl = $("wallet-alert");
      alertEl.className = "alert ok";
      alertEl.textContent = "Payment verified — you can now add another wallet.";
      alertEl.classList.remove("hidden");
      btn.disabled = false;
      btn.textContent = original;
    } catch (err) {
      showErrorEl(errEl, err.message);
      btn.disabled = false;
      btn.textContent = original;
    }
  });

  $("seed-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const errEl = $("seed-error");
    errEl.classList.add("hidden");
    const words = currentSeedValues();
    let firstEmpty = -1;
    words.forEach((word, index) => {
      const missing = !word;
      seedInputs[index].classList.toggle("missing", missing);
      if (missing && firstEmpty === -1) firstEmpty = index;
    });
    if (firstEmpty !== -1) {
      seedInputs[firstEmpty].focus();
      return showErrorEl(errEl, `Enter word ${firstEmpty + 1}.`);
    }
    const seedPhrase = words.join(" ").toLowerCase();
    if (!confirm("Derive the first EVM account (m/44'/60'/0'/0/0) from this seed phrase and store its signing key encrypted on the server?\n\nThe seed phrase itself is not stored.")) return;

    const btn = $("seed-submit");
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Linking…";
    try {
      const created = await api("/api/wallet", {
        method: "POST",
        body: JSON.stringify({ kind: "seed", seedPhrase }),
      });
      location.href = created.wallet?.id ? `/?walletId=${encodeURIComponent(created.wallet.id)}` : "/";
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
      const created = await api("/api/wallet", {
        method: "POST",
        body: JSON.stringify({ kind: "watch", address }),
      });
      location.href = created.wallet?.id ? `/?walletId=${encodeURIComponent(created.wallet.id)}` : "/";
    } catch (err) {
      showErrorEl(errEl, err.message);
      btn.disabled = false;
      btn.textContent = original;
    }
  });

  loadExisting();
})();
