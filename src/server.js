import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import express from "express";
import dotenv from "dotenv";
import { analyzeSite } from "./analyzer.js";
import { generateFixPack, buildAuditReportHtml, streamFixPackZip } from "./fixpack.js";
import {
  recordScanStat,
  addWaitlistLead,
  createLicense,
  consumeLicenseCredit,
  cacheScan,
  getCachedScan,
  getStats
} from "./store.js";
import {
  getPaymentConfig,
  verifyPolarWebhookSignature,
  handlePolarEvent,
  verifyLicenseKey
} from "./payments.js";

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "..", "public");

function createRateLimiter(limit = 20, windowMs = 15 * 60 * 1000) {
  const hits = new Map();
  return (req, res, next) => {
    const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").toString().split(",")[0].trim();
    const now = Date.now();
    const entry = hits.get(ip);
    if (!entry || now > entry.resetAt) {
      hits.set(ip, { count: 1, resetAt: now + windowMs });
      return next();
    }
    entry.count += 1;
    if (entry.count > limit) {
      return res.status(429).json({ error: "Too many scans from this IP. Please try again in a few minutes." });
    }
    return next();
  };
}

function buildPublicScanPayload(scan) {
  const llmsLines = scan.previews.llmsTxt.split("\n");
  const jsonLines = scan.previews.jsonLd.split("\n");
  return {
    scanId: scan.scanId,
    scannedAt: scan.scannedAt,
    url: scan.url,
    origin: scan.origin,
    domain: scan.domain,
    brandName: scan.brandName,
    httpStatus: scan.httpStatus,
    latencyMs: scan.latencyMs,
    score: scan.score,
    grade: scan.grade,
    pillars: scan.pillars,
    criticalIssues: scan.criticalIssues,
    checks: scan.checks.map((c, idx) => ({
      id: c.id,
      pillar: c.pillar,
      title: c.title,
      status: c.status,
      weight: c.weight,
      earned: c.earned,
      locked: idx >= 6 && c.status !== "pass",
      explanation: idx < 6 || c.status === "pass" ? c.explanation : "Unlock the Fix Pack for full check diagnostics and step-by-step remediation.",
      fix: idx < 3 && c.status !== "pass" ? c.fix : null
    })),
    botAudit: scan.botAudit,
    discovery: scan.discovery,
    stats: scan.stats,
    previews: {
      llmsTxt: llmsLines.slice(0, 10).join("\n") + (llmsLines.length > 10 ? "\n# ... full multi-page map included in Fix Pack" : ""),
      jsonLd: jsonLines.slice(0, 14).join("\n") + (jsonLines.length > 14 ? "\n  // ... complete schema graph included in Fix Pack" : "")
    }
  };
}

export function createApp(options = {}) {
  const app = express();
  const env = options.env || process.env;
  const storePath = options.storePath;
  const analyzeFn = options.analyzeFn || analyzeSite;
  const generatePackFn = options.generatePackFn || generateFixPack;
  const scanLimiter = createRateLimiter(options.rateLimit || 20);

  app.disable("x-powered-by");
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    next();
  });

  // Polar webhook needs raw body for HMAC verification
  app.post("/api/webhooks/polar", express.raw({ type: "application/json", limit: "256kb" }), (req, res) => {
    const secret = (env.POLAR_WEBHOOK_SECRET || "").trim();
    const rawBody = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : JSON.stringify(req.body || {});
    if (!verifyPolarWebhookSignature(rawBody, req.headers, secret)) {
      return res.status(401).json({ error: "Invalid webhook signature." });
    }
    try {
      const event = JSON.parse(rawBody);
      const result = handlePolarEvent(event, env, storePath);
      return res.json({ ok: true, ...result });
    } catch {
      return res.status(400).json({ error: "Malformed JSON payload." });
    }
  });

  app.use(express.json({ limit: "256kb" }));
  app.use(express.static(PUBLIC_DIR));

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "citeready" });
  });

  app.get("/api/config", (_req, res) => {
    res.json(getPaymentConfig(env));
  });

  app.post("/api/scan", scanLimiter, async (req, res) => {
    try {
      const url = req.body?.url;
      const result = await analyzeFn(url);
      cacheScan(result);
      recordScanStat(result.domain, storePath);
      res.json(buildPublicScanPayload(result));
    } catch (err) {
      res.status(400).json({ error: err?.message || "Unable to scan this website." });
    }
  });

  app.post("/api/waitlist", (req, res) => {
    const email = String(req.body?.email || "").trim();
    const domain = String(req.body?.domain || "").trim();
    const tier = req.body?.tier === "agency" ? "agency" : "solo";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: "Please enter a valid email address." });
    }
    const lead = addWaitlistLead({ email, domain, tier }, storePath);
    res.json({ ok: true, leadId: lead.id });
  });

  app.post("/api/unlock/verify", async (req, res) => {
    const result = await verifyLicenseKey(req.body?.licenseKey, env, storePath);
    if (!result.valid) {
      return res.status(401).json({ valid: false, error: result.error });
    }
    return res.json({
      valid: true,
      tier: result.license.tier,
      creditsRemaining: result.license.creditsRemaining,
      unlockedDomains: result.license.unlockedDomains
    });
  });

  if (String(env.CITEREADY_DEV_MODE || "").toLowerCase() === "true") {
    app.post("/api/dev/issue-key", (req, res) => {
      const tier = req.body?.tier === "agency" ? "agency" : "solo";
      const license = createLicense({ tier, email: "qa@localhost", source: "dev-mode" }, storePath);
      res.json({ key: license.key, tier: license.tier, creditsRemaining: license.creditsRemaining });
    });
  }

  async function resolveScanForUnlock(req) {
    const scanId = String(req.body?.scanId || "").trim();
    let scan = scanId ? getCachedScan(scanId) : null;
    if (!scan && req.body?.url) {
      scan = await analyzeFn(req.body.url);
      cacheScan(scan);
    }
    return scan;
  }

  app.post("/api/fixpack/download", async (req, res) => {
    try {
      const licenseKey = String(req.body?.licenseKey || "").trim();
      const verify = await verifyLicenseKey(licenseKey, env, storePath);
      if (!verify.valid) {
        return res.status(401).json({ error: verify.error || "Valid license key required." });
      }

      const scan = await resolveScanForUnlock(req);
      if (!scan) {
        return res.status(404).json({ error: "Scan session expired. Please run a fresh scan first." });
      }

      const consume = consumeLicenseCredit(verify.license.key, scan.domain, storePath);
      if (!consume.ok) {
        return res.status(403).json({ error: consume.error });
      }

      const whiteLabel = consume.license.tier === "agency" ? req.body?.whiteLabel || {} : {};
      const spaContext = req.body?.spaContext && typeof req.body.spaContext === "object" ? req.body.spaContext : {};
      const bundle = await generatePackFn(scan, { whiteLabel, spaContext });
      const safeDomain = scan.domain.replace(/[^a-z0-9.-]/gi, "-");

      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", `attachment; filename="citeready-fixpack-${safeDomain}.zip"`);
      await streamFixPackZip(bundle, res);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({ error: err?.message || "Failed to generate Fix Pack." });
      }
    }
  });

  app.post("/api/fixpack/report", async (req, res) => {
    try {
      const licenseKey = String(req.body?.licenseKey || "").trim();
      const verify = await verifyLicenseKey(licenseKey, env, storePath);
      if (!verify.valid) {
        return res.status(401).json({ error: verify.error || "Valid license key required." });
      }
      const scan = await resolveScanForUnlock(req);
      if (!scan) {
        return res.status(404).json({ error: "Scan session expired. Please run a fresh scan first." });
      }
      const consume = consumeLicenseCredit(verify.license.key, scan.domain, storePath);
      if (!consume.ok) {
        return res.status(403).json({ error: consume.error });
      }
      const whiteLabel = consume.license.tier === "agency" ? req.body?.whiteLabel || {} : {};
      const html = buildAuditReportHtml(scan, whiteLabel);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.send(html);
    } catch (err) {
      res.status(500).json({ error: err?.message || "Failed to generate report." });
    }
  });

  app.get("/api/stats", (req, res) => {
    const token = (env.ADMIN_STATS_TOKEN || "").trim();
    if (token) {
      if (req.headers["x-admin-token"] !== token) {
        return res.status(401).json({ error: "Unauthorized" });
      }
    } else {
      const remote = (req.socket.remoteAddress || "").replace("::ffff:", "");
      if (remote !== "127.0.0.1" && remote !== "::1") {
        return res.status(403).json({ error: "Stats endpoint restricted to localhost when ADMIN_STATS_TOKEN is unset." });
      }
    }
    return res.json(getStats(storePath));
  });

  return app;
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  const port = Number(process.env.PORT || 3000);
  const app = createApp();
  app.listen(port, () => {
    console.log(`CiteReady running on http://localhost:${port}`);
  });
}
