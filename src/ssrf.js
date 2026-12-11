import dns from "node:dns";
import net from "node:net";

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_REDIRECTS = 5;
export const USER_AGENT = "CiteReadyBot/1.0 (+https://citeready-ofm7.onrender.com)";

/**
 * Checks whether an IPv4 address string falls into any private, loopback,
 * link-local, CGNAT, multicast, or reserved range.
 */
export function isPrivateIPv4(ip) {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && parts[2] === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && parts[2] === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  return false;
}

/**
 * Checks whether an IPv6 address string is loopback, unspecified, ULA,
 * link-local, multicast, or an IPv4-mapped private IP.
 */
export function isPrivateIPv6(ip) {
  const lower = ip.toLowerCase().split("%")[0];
  if (lower === "::" || lower === "::1" || lower === "0:0:0:0:0:0:0:1" || lower === "0:0:0:0:0:0:0:0") {
    return true;
  }
  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (lower.startsWith("::ffff:")) {
    const rest = lower.slice(7);
    if (net.isIPv4(rest)) return isPrivateIPv4(rest);
    const hexParts = rest.split(":");
    if (hexParts.length === 2) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
        const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPrivateIPv4(ipv4);
      }
    }
    return true;
  }
  const firstHextet = parseInt(lower.split(":")[0] || "0", 16);
  if (Number.isNaN(firstHextet)) return true;
  // fc00::/7 ULA
  if ((firstHextet & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link-local
  if ((firstHextet & 0xffc0) === 0xfe80) return true;
  // ff00::/8 multicast
  if ((firstHextet & 0xff00) === 0xff00) return true;
  return false;
}

export function isPrivateIp(ip) {
  const kind = net.isIP(ip);
  if (kind === 4) return isPrivateIPv4(ip);
  if (kind === 6) return isPrivateIPv6(ip);
  return true;
}

/**
 * Normalizes a user-provided URL, defaulting to https:// when no scheme is
 * given and rejecting unsafe protocols or embedded credentials.
 */
export function normalizeUrl(rawInput) {
  const trimmed = String(rawInput || "").trim();
  if (!trimmed) {
    throw new Error("Please enter a website URL.");
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) && !/^https?:\/\//i.test(trimmed)) {
    throw new Error("Only http:// and https:// URLs are supported.");
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error("Invalid URL format. Example: https://example.com");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are supported.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("URLs with embedded credentials are not allowed.");
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("Local or internal hostnames cannot be scanned.");
  }
  parsed.hash = "";
  return parsed;
}

/**
 * Resolves DNS for a hostname (or checks raw IP literal) and throws if any
 * resolved IP is private, loopback, link-local, or reserved.
 */
export async function assertPublicHost(hostname, lookupFn = dns.promises.lookup) {
  const cleanHost = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!cleanHost || cleanHost === "localhost" || cleanHost.endsWith(".localhost") || cleanHost.endsWith(".local") || cleanHost.endsWith(".internal")) {
    throw new Error("Blocked private or local hostname.");
  }
  if (net.isIP(cleanHost)) {
    if (isPrivateIp(cleanHost)) {
      throw new Error("Blocked private or reserved IP address.");
    }
    return;
  }
  let records;
  try {
    records = await lookupFn(cleanHost, { all: true });
  } catch {
    throw new Error(`Could not resolve domain: ${cleanHost}`);
  }
  if (!records || records.length === 0) {
    throw new Error(`Domain did not resolve to an address: ${cleanHost}`);
  }
  for (const rec of records) {
    if (isPrivateIp(rec.address)) {
      throw new Error("Target resolves to a non-public IP address.");
    }
  }
}

async function readBodyLimited(response, maxBytes) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Performs an SSRF-safe HTTP(S) fetch with manual redirect validation,
 * timeout, and response size cap.
 */
export async function safeFetch(rawUrl, options = {}) {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_BYTES,
    lookupFn = dns.promises.lookup,
    fetchFn = globalThis.fetch,
    headers = {}
  } = options;

  let currentUrl = normalizeUrl(rawUrl);
  const start = Date.now();

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicHost(currentUrl.hostname, lookupFn);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetchFn(currentUrl.toString(), {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "text/html,application/xhtml+xml,text/plain,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          ...headers
        }
      });
    } finally {
      clearTimeout(timer);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) {
        return {
          ok: false,
          status: res.status,
          url: currentUrl.toString(),
          headers: res.headers,
          text: "",
          latencyMs: Date.now() - start
        };
      }
      if (hop === MAX_REDIRECTS) {
        throw new Error("Too many redirects while fetching target URL.");
      }
      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
        throw new Error("Redirected to an unsupported protocol.");
      }
      currentUrl = normalizeUrl(nextUrl.toString());
      continue;
    }

    const text = await readBodyLimited(res, maxBytes);
    return {
      ok: res.ok,
      status: res.status,
      url: currentUrl.toString(),
      headers: res.headers,
      text,
      latencyMs: Date.now() - start
    };
  }

  throw new Error("Exceeded maximum redirect hops.");
}
