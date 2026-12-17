(() => {
  const form = document.getElementById("auth-form");
  if (!form) return;

  const email = document.getElementById("email");
  const password = document.getElementById("password");
  const errorEl = document.getElementById("form-error");
  const btn = form.querySelector('button[type="submit"]');
  const originalLabel = btn.textContent;

  function showError(message) {
    errorEl.textContent = message;
    errorEl.classList.remove("hidden");
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorEl.classList.add("hidden");

    const mode = form.dataset.mode;
    const em = (email.value || "").trim();
    const pw = password.value || "";

    if (!em || !pw) return showError("Enter both email and password.");
    if (mode === "signup" && pw.length < 8) return showError("Password must be at least 8 characters.");

    btn.disabled = true;
    btn.textContent = mode === "login" ? "Signing in…" : "Creating account…";

    try {
      const res = await fetch(`/api/auth/${mode}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: em, password: pw }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "Something went wrong. Try again.");
      location.href = "/";
    } catch (err) {
      showError(err.message);
      btn.disabled = false;
      btn.textContent = originalLabel;
    }
  });
})();
