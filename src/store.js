import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const DATA_DIR = path.resolve(process.cwd(), "data");
const STORE_PATH = path.join(DATA_DIR, "store.json");
const SCAN_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_CACHED_SCANS = 100;

const scanCache = new Map();

function defaultStore() {
  return {
    totalScans: 0,
    uniqueDomains: [],
    leads: [],
    licenses: {}
  };
}

function ensureStoreFile(storePath = STORE_PATH) {
  const dir = path.dirname(storePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (!fs.existsSync(storePath)) {
    fs.writeFileSync(storePath, JSON.stringify(defaultStore(), null, 2), "utf8");
  }
}

export function readStore(storePath = STORE_PATH) {
  ensureStoreFile(storePath);
  try {
    const raw = fs.readFileSync(storePath, "utf8");
    const parsed = JSON.parse(raw);
    return {
      totalScans: Number(parsed.totalScans || 0),
      uniqueDomains: Array.isArray(parsed.uniqueDomains) ? parsed.uniqueDomains : [],
      leads: Array.isArray(parsed.leads) ? parsed.leads : [],
      licenses: parsed.licenses && typeof parsed.licenses === "object" ? parsed.licenses : {}
    };
  } catch {
    return defaultStore();
  }
}

export function writeStore(data, storePath = STORE_PATH) {
  ensureStoreFile(storePath);
  const tmpPath = `${storePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmpPath, storePath);
}

export function recordScanStat(domain, storePath = STORE_PATH) {
  const store = readStore(storePath);
  store.totalScans += 1;
  if (domain && !store.uniqueDomains.includes(domain)) {
    store.uniqueDomains.push(domain);
  }
  writeStore(store, storePath);
}

export function addWaitlistLead({ email, domain, tier }, storePath = STORE_PATH) {
  const store = readStore(storePath);
  const entry = {
    id: crypto.randomUUID(),
    email: String(email || "").trim().toLowerCase(),
    domain: String(domain || "").trim().toLowerCase(),
    tier: tier === "agency" ? "agency" : "solo",
    createdAt: new Date().toISOString()
  };
  store.leads.push(entry);
  writeStore(store, storePath);
  return entry;
}

export function createLicense({ key = "", tier, email = "", source = "manual" }, storePath = STORE_PATH) {
  const store = readStore(storePath);
  const normalizedTier = tier === "agency" ? "agency" : "solo";
  const prefix = normalizedTier === "agency" ? "CR-AGY" : "CR-SOLO";
  const cleanExplicit = String(key || "").trim().toUpperCase();
  const code = cleanExplicit || `${prefix}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  const license = {
    key: code,
    tier: normalizedTier,
    creditsRemaining: normalizedTier === "agency" ? 10 : 1,
    unlockedDomains: [],
    email,
    source,
    createdAt: new Date().toISOString()
  };
  store.licenses[code] = license;
  writeStore(store, storePath);
  return license;
}

export function getLicense(key, storePath = STORE_PATH) {
  const cleanKey = String(key || "").trim().toUpperCase();
  if (!cleanKey) return null;
  const store = readStore(storePath);
  return store.licenses[cleanKey] || null;
}

export function consumeLicenseCredit(key, domain, storePath = STORE_PATH) {
  const cleanKey = String(key || "").trim().toUpperCase();
  const cleanDomain = String(domain || "").trim().toLowerCase();
  const store = readStore(storePath);
  const lic = store.licenses[cleanKey];
  if (!lic) {
    return { ok: false, error: "Invalid license key." };
  }
  if (lic.unlockedDomains.includes(cleanDomain)) {
    return { ok: true, license: lic, alreadyUnlocked: true };
  }
  if (lic.creditsRemaining <= 0) {
    return { ok: false, error: "No Fix Pack credits remaining on this license key." };
  }
  lic.creditsRemaining -= 1;
  lic.unlockedDomains.push(cleanDomain);
  lic.lastUsedAt = new Date().toISOString();
  store.licenses[cleanKey] = lic;
  writeStore(store, storePath);
  return { ok: true, license: lic, alreadyUnlocked: false };
}

export function cacheScan(scanResult) {
  const now = Date.now();
  for (const [k, v] of scanCache.entries()) {
    if (now - v.cachedAt > SCAN_TTL_MS) {
      scanCache.delete(k);
    }
  }
  if (scanCache.size >= MAX_CACHED_SCANS) {
    const oldestKey = scanCache.keys().next().value;
    if (oldestKey) scanCache.delete(oldestKey);
  }
  scanCache.set(scanResult.scanId, { data: scanResult, cachedAt: now });
}

export function getCachedScan(scanId) {
  const entry = scanCache.get(scanId);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > SCAN_TTL_MS) {
    scanCache.delete(scanId);
    return null;
  }
  return entry.data;
}

export function getStats(storePath = STORE_PATH) {
  const store = readStore(storePath);
  return {
    totalScans: store.totalScans,
    uniqueDomainsCount: store.uniqueDomains.length,
    leadsCount: store.leads.length,
    licensesIssued: Object.keys(store.licenses).length
  };
}
