import crypto from "node:crypto";
import { createLicense, getLicense } from "./store.js";

export function getPaymentConfig(env = process.env) {
  const soloCheckoutUrl = (env.POLAR_SOLO_CHECKOUT_URL || "").trim();
  const agencyCheckoutUrl = (env.POLAR_AGENCY_CHECKOUT_URL || "").trim();
  const devMode = String(env.CITEREADY_DEV_MODE || "").toLowerCase() === "true";

  return {
    paymentsLive: Boolean(soloCheckoutUrl && agencyCheckoutUrl),
    soloCheckoutUrl,
    agencyCheckoutUrl,
    devMode
  };
}

/**
 * Verifies Standard Webhooks / Polar HMAC-SHA256 signature header.
 * Polar signs `${webhook-id}.${webhook-timestamp}.${rawBody}` using base64 secret.
 */
export function verifyPolarWebhookSignature(rawBody, headers, secret) {
  if (!secret) return false;
  const sigHeader = headers["webhook-signature"] || headers["x-polar-signature"] || "";
  const msgId = headers["webhook-id"] || "";
  const timestamp = headers["webhook-timestamp"] || "";
  if (!sigHeader || !msgId || !timestamp) return false;

  const secretClean = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  const keyBytes = Buffer.from(secretClean, "base64");
  const signedPayload = `${msgId}.${timestamp}.${rawBody}`;
  const expected = crypto.createHmac("sha256", keyBytes).update(signedPayload).digest("base64");

  const candidates = String(sigHeader)
    .split(" ")
    .map((part) => part.replace(/^v1,/, "").trim())
    .filter(Boolean);

  return candidates.some((cand) => {
    const a = Buffer.from(cand);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  });
}

/**
 * Processes a verified Polar order event and issues a CiteReady license key.
 */
export function handlePolarEvent(event, env = process.env, storePath) {
  const type = event?.type || "";
  if (type !== "order.paid" && type !== "checkout.updated") {
    return { handled: false, reason: `Ignored event type ${type}` };
  }
  if (type === "checkout.updated" && event?.data?.status !== "succeeded") {
    return { handled: false, reason: "Checkout not yet succeeded" };
  }

  const productId = event?.data?.product_id || event?.data?.product?.id || "";
  const agencyProductId = (env.POLAR_AGENCY_PRODUCT_ID || "").trim();
  const tier = agencyProductId && productId === agencyProductId ? "agency" : "solo";
  const email = event?.data?.customer_email || event?.data?.customer?.email || "";

  const license = createLicense({ tier, email, source: "polar-webhook" }, storePath);
  return { handled: true, license };
}

/**
 * Validates a license key against local store, or against Polar License Key
 * API if configured, caching a local license record when validated remotely.
 */
export async function verifyLicenseKey(rawKey, env = process.env, storePath, fetchFn = globalThis.fetch) {
  const key = String(rawKey || "").trim();
  if (!key) return { valid: false, error: "Please enter a license key." };

  const local = getLicense(key, storePath);
  if (local) {
    return {
      valid: local.creditsRemaining > 0 || local.unlockedDomains.length > 0,
      license: local
    };
  }

  const token = (env.POLAR_ACCESS_TOKEN || "").trim();
  const orgId = (env.POLAR_ORGANIZATION_ID || "").trim();
  if (orgId) {
    try {
      const headers = { "Content-Type": "application/json" };
      if (token) headers.Authorization = `Bearer ${token}`;

      const res = await fetchFn("https://api.polar.sh/v1/customer-portal/license-keys/validate", {
        method: "POST",
        headers,
        body: JSON.stringify({ key, organization_id: orgId })
      });
      if (res.ok) {
        const data = await res.json();
        if (data && (!data.status || data.status === "granted")) {
          const agencyBenefitId = (env.POLAR_AGENCY_BENEFIT_ID || "").trim();
          const agencyProductId = (env.POLAR_AGENCY_PRODUCT_ID || "").trim();
          const isAgency =
            (agencyBenefitId && data.benefit_id === agencyBenefitId) ||
            (agencyProductId && data.benefit_id === agencyProductId) ||
            /^CR-AGY/i.test(key);
          const tier = isAgency ? "agency" : "solo";
          const created = createLicense({ key, tier, source: "polar-api" }, storePath);
          return { valid: true, license: created };
        }
      }
    } catch {
      // Fall through to invalid response
    }
  }

  return { valid: false, error: "License key not found or expired." };
}
