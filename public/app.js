(() => {
  const form = document.getElementById("scan-form");
  const urlInput = document.getElementById("url-input");
  const scanBtn = document.getElementById("scan-btn");
  const errorBox = document.getElementById("scan-error");
  const loadingBox = document.getElementById("scan-loading");
  const loadingStage = document.getElementById("loading-stage");
  const resultsSec = document.getElementById("results-section");

  const licenseInput = document.getElementById("license-input");
  const verifyBtn = document.getElementById("verify-key-btn");
  const devKeyBtn = document.getElementById("dev-key-btn");
  const licenseStatus = document.getElementById("license-status");
  const agencyBox = document.getElementById("agency-whitelabel");
  const downloadActions = document.getElementById("download-actions");
  const downloadZipBtn = document.getElementById("download-zip-btn");
  const openReportBtn = document.getElementById("open-report-btn");

  const modal = document.getElementById("waitlist-modal");
  const closeModalBtn = document.getElementById("close-modal");
  const waitlistForm = document.getElementById("waitlist-form");
  const wlFeedback = document.getElementById("wl-feedback");

  let appConfig = { paymentsLive: false, soloCheckoutUrl: "", agencyCheckoutUrl: "", devMode: false };
  let currentScan = null;
  let verifiedKey = null;
  let selectedTier = "solo";

  const esc = (s) =>
    String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  async function loadConfig() {
    try {
      const res = await fetch("/api/config");
      if (res.ok) {
        appConfig = await res.json();
        if (appConfig.devMode) {
          devKeyBtn.classList.remove("hidden");
        }
      }
    } catch (_) {}
  }
  loadConfig();

  document.querySelectorAll(".sample-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      urlInput.value = btn.dataset.url;
      form.dispatchEvent(new Event("submit", { cancelable: true }));
    });
  });

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById(`tab-${btn.dataset.tab}`).classList.add("active");
    });
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const targetUrl = urlInput.value.trim();
    if (!targetUrl) return;

    errorBox.classList.add("hidden");
    loadingBox.classList.remove("hidden");
    scanBtn.disabled = true;

    const stages = [
      "Fetching homepage & HTTP headers...",
      "Checking 14 AI crawlers in robots.txt...",
      "Inspecting /llms.txt, sitemaps & JSON-LD...",
      "Calculating 26-check AI Readiness score..."
    ];
    let stageIdx = 0;
    loadingStage.textContent = stages[0];
    const stageTimer = setInterval(() => {
      stageIdx = (stageIdx + 1) % stages.length;
      loadingStage.textContent = stages[stageIdx];
    }, 1100);

    try {
      const res = await fetch("/api/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: targetUrl })
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Audit failed.");
      }
      currentScan = data;
      renderScan(data);
      resultsSec.classList.remove("hidden");
      resultsSec.scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (err) {
      errorBox.textContent = err.message || "Could not audit that website.";
      errorBox.classList.remove("hidden");
    } finally {
      clearInterval(stageTimer);
      loadingBox.classList.add("hidden");
      scanBtn.disabled = false;
    }
  });

  function renderScan(d) {
    const circumference = 314.16;
    const offset = circumference - (circumference * Math.max(0, Math.min(100, d.score))) / 100;
    const arc = document.getElementById("gauge-arc");
    arc.style.strokeDashoffset = String(offset);
    arc.style.stroke = d.score >= 80 ? "#059669" : d.score >= 55 ? "#d97706" : "#dc2626";

    document.getElementById("res-score").textContent = String(d.score);
    document.getElementById("res-grade").textContent = `Grade ${d.grade}`;
    document.getElementById("res-domain").textContent = d.domain;
    document.getElementById("preview-domain").textContent = d.domain;
    document.getElementById("res-meta-pill").textContent = `HTTP ${d.httpStatus} · ${d.latencyMs}ms · ${d.stats.wordCount} words`;

    const verdict =
      d.score >= 80
        ? "Strong AI search foundation. A few targeted schema and llms.txt enhancements can push you to near-100%."
        : d.score >= 55
          ? "Partial visibility. AI assistants can reach parts of your site, but missing discovery files or schema limit citations."
          : "Critical visibility gaps. AI assistants likely struggle to parse or cite your site reliably today.";
    document.getElementById("res-verdict").textContent = verdict;

    document.getElementById("res-pillars").innerHTML = d.pillars
      .map((p) => {
        const color = p.percent >= 75 ? "#059669" : p.percent >= 45 ? "#d97706" : "#dc2626";
        return `
          <div class="pillar-item">
            <div class="pillar-top"><span>${esc(p.name)}</span><span>${p.score}/${p.max}</span></div>
            <div class="bar-track"><div class="bar-fill" style="width:${p.percent}%;background:${color};"></div></div>
          </div>
        `;
      })
      .join("");

    document.getElementById("res-bot-summary").textContent =
      d.botAudit.blockedCount === 0
        ? "All 14 bots allowed"
        : `${d.botAudit.blockedCount} of 14 bots blocked`;

    document.getElementById("res-bots").innerHTML = d.botAudit.bots
      .map((b) => {
        const label = b.status === "blocked" ? "Blocked" : b.status === "allowed" ? "Allowed" : "Open";
        return `
          <div class="bot-chip">
            <div>
              <strong>${esc(b.name)}</strong>
              <div class="bot-vendor">${esc(b.vendor)} · ${esc(b.role)}</div>
            </div>
            <span class="status-badge status-${esc(b.status)}">${label}</span>
          </div>
        `;
      })
      .join("");

    const critEl = document.getElementById("res-critical");
    if (!d.criticalIssues || d.criticalIssues.length === 0) {
      critEl.innerHTML = `<div class="crit-item">No critical issues found — every check passed!</div>`;
    } else {
      critEl.innerHTML = d.criticalIssues
        .map(
          (c) => `
          <div class="crit-item">
            <div class="crit-top">
              <strong>${esc(c.title)}</strong>
              <span class="status-badge status-${esc(c.status)}">${esc(c.status.toUpperCase())}</span>
            </div>
            <div class="muted-sm">${esc(c.explanation)}</div>
            <div class="crit-fix">Fix: ${esc(c.fix)}</div>
          </div>
        `
        )
        .join("");
    }

    document.getElementById("code-llms").textContent = d.previews.llmsTxt;
    document.getElementById("code-schema").textContent = d.previews.jsonLd;

    document.getElementById("all-checks-list").innerHTML = d.checks
      .map(
        (c) => `
        <div class="check-row">
          <div>
            <strong>${esc(c.title)}</strong>
            <div class="muted-sm">${esc(c.explanation)}</div>
          </div>
          <span class="status-badge status-${esc(c.status)}">${c.earned}/${c.weight}</span>
        </div>
      `
      )
      .join("");
  }

  async function verifyKey(keyToCheck) {
    licenseStatus.textContent = "Checking license key...";
    try {
      const res = await fetch("/api/unlock/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ licenseKey: keyToCheck })
      });
      const data = await res.json();
      if (!res.ok || !data.valid) {
        verifiedKey = null;
        downloadActions.classList.add("hidden");
        agencyBox.classList.add("hidden");
        licenseStatus.textContent = data.error || "Invalid license key.";
        return;
      }
      verifiedKey = keyToCheck;
      licenseStatus.textContent = `Unlocked (${data.tier.toUpperCase()} tier · ${data.creditsRemaining} site credit(s) remaining)`;
      downloadActions.classList.remove("hidden");
      if (data.tier === "agency") {
        agencyBox.classList.remove("hidden");
      } else {
        agencyBox.classList.add("hidden");
      }
    } catch {
      licenseStatus.textContent = "Network error while checking key.";
    }
  }

  verifyBtn.addEventListener("click", () => {
    const val = licenseInput.value.trim();
    if (val) verifyKey(val);
  });

  devKeyBtn.addEventListener("click", async () => {
    const res = await fetch("/api/dev/issue-key", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tier: "agency" })
    });
    const data = await res.json();
    if (data.key) {
      licenseInput.value = data.key;
      await verifyKey(data.key);
    }
  });

  function whiteLabelPayload() {
    return {
      agencyName: document.getElementById("wl-agency-name").value.trim(),
      agencyUrl: document.getElementById("wl-agency-url").value.trim(),
      clientName: document.getElementById("wl-client-name").value.trim()
    };
  }

  downloadZipBtn.addEventListener("click", async () => {
    if (!currentScan || !verifiedKey) return;
    licenseStatus.textContent = "Crawling up to 15 pages and building your Fix Pack .zip...";
    try {
      const res = await fetch("/api/fixpack/download", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          licenseKey: verifiedKey,
          scanId: currentScan.scanId,
          url: currentScan.url,
          whiteLabel: whiteLabelPayload()
        })
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Download failed.");
      }
      const blob = await res.blob();
      const dlUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = dlUrl;
      a.download = `citeready-fixpack-${currentScan.domain}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(dlUrl);
      await verifyKey(verifiedKey);
    } catch (err) {
      licenseStatus.textContent = err.message;
    }
  });

  openReportBtn.addEventListener("click", async () => {
    if (!currentScan || !verifiedKey) return;
    const res = await fetch("/api/fixpack/report", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        licenseKey: verifiedKey,
        scanId: currentScan.scanId,
        url: currentScan.url,
        whiteLabel: whiteLabelPayload()
      })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      licenseStatus.textContent = err.error || "Could not generate report.";
      return;
    }
    const html = await res.text();
    const w = window.open("", "_blank");
    if (w) {
      w.document.open();
      w.document.write(html);
      w.document.close();
    }
  });

  document.querySelectorAll(".buy-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedTier = btn.dataset.tier || "solo";
      const targetCheckout = selectedTier === "agency" ? appConfig.agencyCheckoutUrl : appConfig.soloCheckoutUrl;
      if (appConfig.paymentsLive && targetCheckout) {
        window.open(targetCheckout, "_blank", "noopener,noreferrer");
        return;
      }
      wlFeedback.textContent = "";
      document.getElementById("modal-sub").textContent =
        selectedTier === "agency"
          ? "Reserve the €49 Agency 10-Pack (one-time). We'll email your checkout link as soon as live billing finishes activating."
          : "Reserve the €19 Solo Fix Pack (one-time). We'll email your checkout link as soon as live billing finishes activating.";
      modal.classList.remove("hidden");
    });
  });

  closeModalBtn.addEventListener("click", () => modal.classList.add("hidden"));
  modal.addEventListener("click", (e) => {
    if (e.target === modal) modal.classList.add("hidden");
  });

  waitlistForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = document.getElementById("wl-email").value.trim();
    const domain = currentScan ? currentScan.domain : urlInput.value.trim();
    const res = await fetch("/api/waitlist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, domain, tier: selectedTier })
    });
    const data = await res.json();
    if (!res.ok) {
      wlFeedback.textContent = data.error || "Please enter a valid email.";
      return;
    }
    wlFeedback.textContent = "Saved! You're on the priority founder list.";
    waitlistForm.reset();
  });
})();
