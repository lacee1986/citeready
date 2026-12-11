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
  const spaContextBox = document.getElementById("spa-context-box");
  const agencyBox = document.getElementById("agency-whitelabel");
  const downloadActions = document.getElementById("download-actions");
  const downloadZipBtn = document.getElementById("download-zip-btn");
  const openReportBtn = document.getElementById("open-report-btn");

  const modal = document.getElementById("waitlist-modal");
  const closeModalBtn = document.getElementById("close-modal");
  const waitlistForm = document.getElementById("waitlist-form");
  const wlFeedback = document.getElementById("wl-feedback");

  const HUMAN_BOT_LABELS = {
    "OAI-SearchBot": "ChatGPT Search",
    "ChatGPT-User": "ChatGPT Live Link Reader",
    PerplexityBot: "Perplexity Search",
    "Claude-SearchBot": "Claude Search",
    DuckAssistBot: "DuckDuckGo AI Answers"
  };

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
      "Fetching homepage and HTTP headers...",
      "Checking 14 AI crawlers in robots.txt...",
      "Inspecting /llms.txt, sitemaps, and JSON-LD...",
      "Calculating your 26-check readiness score..."
    ];
    let stageIdx = 0;
    loadingStage.textContent = stages[0];
    const stageTimer = setInterval(() => {
      stageIdx = (stageIdx + 1) % stages.length;
      loadingStage.textContent = stages[stageIdx];
    }, 1000);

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
    if (verifiedKey && d.stats && d.stats.isSpaShell) {
      spaContextBox.classList.remove("hidden");
    } else {
      spaContextBox.classList.add("hidden");
    }
    const gradeTile = document.getElementById("grade-tile");
    gradeTile.className = `grade-tile grade-${String(d.grade || "c").toLowerCase()}`;
    document.getElementById("res-grade").textContent = d.grade;
    document.getElementById("res-score").textContent = `${d.score} / 100`;
    document.getElementById("res-domain").textContent = d.domain;
    document.getElementById("preview-domain").textContent = d.domain;
    document.getElementById("res-meta-pill").textContent = `HTTP ${d.httpStatus}, ${d.latencyMs}ms response, ${d.stats.wordCount} readable words`;

    const verdict =
      d.score >= 80
        ? "Strong AI search readiness. Fixing the remaining items below will tighten brand citations."
        : d.score >= 55
          ? "Mixed readiness. AI assistants can reach parts of your site, but missing discovery files or schema hold back citations."
          : "Critical visibility gaps. AI assistants are either blocked or cannot read enough content from your initial HTML.";
    document.getElementById("res-verdict").textContent = verdict;

    document.getElementById("res-pillars").innerHTML = d.pillars
      .map((p) => {
        const color = p.percent >= 75 ? "#15803d" : p.percent >= 45 ? "#b45309" : "#be123c";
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
        ? "All 14 crawlers allowed"
        : `${d.botAudit.blockedCount} of 14 crawlers blocked`;

    const searchBots = d.botAudit.bots.filter((b) => b.criticalForSearch);
    const trainingBots = d.botAudit.bots.filter((b) => !b.criticalForSearch);

    document.getElementById("res-search-bots").innerHTML = searchBots
      .map((b) => {
        const label = b.status === "blocked" ? "Blocked" : b.status === "allowed" ? "Allowed" : "Open";
        const humanName = HUMAN_BOT_LABELS[b.name] || b.name;
        const ruleInfo = b.matchedRule ? ` (${b.matchedRule})` : "";
        return `
          <div class="search-bot-row">
            <div>
              <div class="bot-human">${esc(humanName)}</div>
              <div class="bot-tech">${esc(b.name)}${esc(ruleInfo)}</div>
            </div>
            <span class="badge status-${esc(b.status)}">${label}</span>
          </div>
        `;
      })
      .join("");

    document.getElementById("res-training-bots").innerHTML = trainingBots
      .map((b) => {
        const label = b.status === "blocked" ? "Blocked" : b.status === "allowed" ? "Allowed" : "Open";
        return `
          <tr>
            <td>${esc(b.name)}</td>
            <td>${esc(b.vendor)}</td>
            <td><span class="badge status-${esc(b.status)}">${label}</span></td>
            <td><code>${esc(b.matchedRule || "Default allow")}</code></td>
          </tr>
        `;
      })
      .join("");

    const critEl = document.getElementById("res-critical");
    if (!d.criticalIssues || d.criticalIssues.length === 0) {
      critEl.innerHTML = `<div class="fix-item">All 26 technical checks passed.</div>`;
    } else {
      critEl.innerHTML = d.criticalIssues
        .map(
          (c) => `
          <div class="fix-item">
            <div class="fix-top">
              <strong>${esc(c.title)}</strong>
              <span class="badge status-${esc(c.status)}">${esc(c.status)}</span>
            </div>
            <div class="muted">${esc(c.explanation)}</div>
            <div class="fix-how">How to fix: ${esc(c.fix)}</div>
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
            <div class="muted">${esc(c.explanation)}</div>
          </div>
          <span class="badge status-${esc(c.status)}">${c.earned}/${c.weight}</span>
        </div>
      `
      )
      .join("");
  }

  function setLicenseStatus(text, tone = "") {
    licenseStatus.className = `status-note ${tone ? `status-${tone}` : "muted"}`;
    if (tone === "working") {
      licenseStatus.innerHTML = `<span class="spinner" aria-hidden="true"></span><span>${esc(text)}</span>`;
    } else {
      licenseStatus.textContent = text;
    }
  }

  async function verifyKey(keyToCheck, options = {}) {
    if (!options.silent) {
      setLicenseStatus("Checking license key...", "working");
    }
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
        setLicenseStatus(data.error || "Invalid license key.", "error");
        return null;
      }
      verifiedKey = keyToCheck;
      if (!options.keepStatus) {
        setLicenseStatus(`Verified (${data.tier} tier, ${data.creditsRemaining} site credit(s) left)`, "ok");
      }
      downloadActions.classList.remove("hidden");
      if (data.tier === "agency") {
        agencyBox.classList.remove("hidden");
      } else {
        agencyBox.classList.add("hidden");
      }
      if (currentScan && currentScan.stats && currentScan.stats.isSpaShell) {
        spaContextBox.classList.remove("hidden");
      } else {
        spaContextBox.classList.add("hidden");
      }
      return data;
    } catch {
      setLicenseStatus("Network error while checking key.", "error");
      return null;
    }
  }

  verifyBtn.addEventListener("click", async () => {
    const val = licenseInput.value.trim();
    if (!val) return;
    verifyBtn.disabled = true;
    const prevText = verifyBtn.textContent;
    verifyBtn.textContent = "Checking...";
    try {
      await verifyKey(val);
    } finally {
      verifyBtn.disabled = false;
      verifyBtn.textContent = prevText;
    }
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

  function spaContextPayload() {
    if (!currentScan || !currentScan.stats || !currentScan.stats.isSpaShell) return {};
    return {
      routes: document.getElementById("spa-routes").value.trim(),
      pricing: document.getElementById("spa-pricing").value.trim(),
      summary: document.getElementById("spa-summary").value.trim()
    };
  }

  downloadZipBtn.addEventListener("click", async () => {
    if (!currentScan || !verifiedKey) return;
    downloadZipBtn.disabled = true;
    openReportBtn.disabled = true;
    const prevText = downloadZipBtn.textContent;
    downloadZipBtn.textContent = "Crawling pages & building zip...";
    setLicenseStatus("Crawling up to 15 pages and packaging your zip (usually 5–15 seconds)...", "working");
    try {
      const res = await fetch("/api/fixpack/download", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          licenseKey: verifiedKey,
          scanId: currentScan.scanId,
          url: currentScan.url,
          whiteLabel: whiteLabelPayload(),
          spaContext: spaContextPayload()
        })
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Download failed.");
      }
      const blob = await res.blob();
      const dlUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const filename = `citeready-fixpack-${currentScan.domain}.zip`;
      a.href = dlUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(dlUrl);
      const updated = await verifyKey(verifiedKey, { silent: true, keepStatus: true });
      const creditsNote = updated ? ` (${updated.creditsRemaining} site credit(s) left)` : "";
      setLicenseStatus(`Download started: ${filename}${creditsNote}`, "ok");
    } catch (err) {
      setLicenseStatus(err.message || "Download failed.", "error");
    } finally {
      downloadZipBtn.disabled = false;
      openReportBtn.disabled = false;
      downloadZipBtn.textContent = prevText;
    }
  });

  openReportBtn.addEventListener("click", async () => {
    if (!currentScan || !verifiedKey) return;
    openReportBtn.disabled = true;
    downloadZipBtn.disabled = true;
    const prevText = openReportBtn.textContent;
    openReportBtn.textContent = "Generating report...";
    setLicenseStatus("Preparing printable audit report...", "working");
    try {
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
        setLicenseStatus(err.error || "Could not generate report.", "error");
        return;
      }
      const html = await res.text();
      const w = window.open("", "_blank");
      if (w) {
        w.document.open();
        w.document.write(html);
        w.document.close();
      }
      setLicenseStatus("Opened printable audit report in a new tab.", "ok");
    } catch {
      setLicenseStatus("Network error while generating report.", "error");
    } finally {
      openReportBtn.disabled = false;
      downloadZipBtn.disabled = false;
      openReportBtn.textContent = prevText;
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
          ? "Leave your email and we will send the €49 Agency 10-Pack checkout link as soon as billing finishes activating."
          : "Leave your email and we will send the €19 Single Site Fix Pack checkout link as soon as billing finishes activating.";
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
    wlFeedback.textContent = "Saved. We will send your link shortly.";
    waitlistForm.reset();
  });
})();
