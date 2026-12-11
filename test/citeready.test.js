import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { Writable } from "node:stream";
import { normalizeUrl, assertPublicHost, isPrivateIp, safeFetch } from "../src/ssrf.js";
import { analyzeAiBots } from "../src/robots.js";
import { analyzeSite } from "../src/analyzer.js";
import { generateFixPack, streamFixPackZip } from "../src/fixpack.js";
import { verifyLicenseKey } from "../src/payments.js";
import { createApp } from "../src/server.js";

const tempDirs = [];
function makeTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "citeready-test-"));
  tempDirs.push(dir);
  return path.join(dir, "store.json");
}

after(() => {
  for (const d of tempDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("SSRF Protection", () => {
  it("normalizes domains and rejects unsafe schemes or local hostnames", () => {
    assert.equal(normalizeUrl("example.com").toString(), "https://example.com/");
    assert.throws(() => normalizeUrl("file:///etc/passwd"), /Only http/);
    assert.throws(() => normalizeUrl("http://localhost:3000"), /Local or internal/);
    assert.throws(() => normalizeUrl("https://user:pass@example.com"), /credentials/);
  });

  it("blocks private, loopback, link-local, and IPv6 local addresses", async () => {
    assert.equal(isPrivateIp("127.0.0.1"), true);
    assert.equal(isPrivateIp("169.254.169.254"), true);
    assert.equal(isPrivateIp("10.0.0.5"), true);
    assert.equal(isPrivateIp("172.16.0.1"), true);
    assert.equal(isPrivateIp("192.168.1.1"), true);
    assert.equal(isPrivateIp("::1"), true);
    assert.equal(isPrivateIp("::ffff:127.0.0.1"), true);
    assert.equal(isPrivateIp("93.184.216.34"), false);

    await assert.rejects(() => assertPublicHost("127.0.0.1"), /Blocked private/);
    await assert.rejects(() => assertPublicHost("169.254.169.254"), /Blocked private/);
    await assert.rejects(
      () => assertPublicHost("evil.example", async () => [{ address: "10.0.0.1", family: 4 }]),
      /non-public IP/
    );
  });

  it("blocks redirects targeting private IPs", async () => {
    const mockLookup = async () => [{ address: "93.184.216.34", family: 4 }];
    const mockFetch = async () => ({
      status: 302,
      headers: new Headers({ location: "http://127.0.0.1/admin" })
    });
    await assert.rejects(
      () => safeFetch("https://public.example", { lookupFn: mockLookup, fetchFn: mockFetch }),
      /Blocked private/
    );
  });
});

describe("robots.txt 14-Bot AI Matrix Parser", () => {
  it("handles wildcard blocks with specific bot overrides and all 14 bots", () => {
    const robots = `
User-agent: *
Disallow: /

User-agent: OAI-SearchBot
Allow: /

User-agent: PerplexityBot
Allow: /

Sitemap: https://acme.test/sitemap.xml
`;
    const res = analyzeAiBots(robots, true);
    assert.equal(res.bots.length, 14);
    assert.equal(res.sitemaps[0], "https://acme.test/sitemap.xml");
    assert.equal(res.bots.find((b) => b.name === "OAI-SearchBot").status, "allowed");
    assert.equal(res.bots.find((b) => b.name === "PerplexityBot").status, "allowed");
    assert.equal(res.bots.find((b) => b.name === "GPTBot").status, "blocked");
    assert.equal(res.bots.find((b) => b.name === "ClaudeBot").status, "blocked");
  });

  it("defaults to open when robots.txt is missing", () => {
    const res = analyzeAiBots("", false);
    assert.equal(res.bots.length, 14);
    assert.equal(res.blockedCount, 0);
    assert.ok(res.bots.every((b) => b.status === "default-allowed"));
  });
});

describe("26-Check Analyzer & SPA Detection", () => {
  it("scores a well-structured site high and flags an empty SPA shell low", async () => {
    const goodFixtures = {
      "https://good.example/": {
        status: 200,
        url: "https://good.example/",
        latencyMs: 120,
        headers: new Headers(),
        text: `<!doctype html><html><head>
          <title>Acme AI Analytics — Automated Reporting Platform</title>
          <meta name="description" content="Acme AI Analytics helps finance and ops teams generate accurate weekly metrics in seconds without manual spreadsheets." />
          <link rel="canonical" href="https://good.example/" />
          <meta property="og:title" content="Acme AI Analytics" />
          <meta property="og:description" content="Automated reporting for ops teams." />
          <script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Acme","sameAs":["https://x.com/acme"]}</script>
        </head><body>
          <header><nav><a href="/pricing">Pricing</a><a href="/about">About</a><a href="/privacy">Privacy</a></nav></header>
          <main>
            <h1>Acme AI Analytics</h1>
            <h2>Why teams use Acme?</h2>
            <p>${"Reliable reporting saves engineering teams hours every single week across finance and customer operations. ".repeat(15)}</p>
            <h2>How pricing works</h2>
            <p>Simple transparent plans for startups and agencies.</p>
          </main>
        </body></html>`
      },
      "https://good.example/robots.txt": { status: 200, text: "User-agent: *\nAllow: /\nSitemap: https://good.example/sitemap.xml" },
      "https://good.example/llms.txt": { status: 200, text: "# Acme\n\n> Automated reporting platform.\n\n- [Pricing](https://good.example/pricing)" },
      "https://good.example/llms-full.txt": { status: 200, text: "# Acme Full\n\nDetailed documentation and pricing overview for AI agents reading this site." },
      "https://good.example/sitemap.xml": { status: 200, text: "<urlset><url><loc>https://good.example/pricing</loc></url></urlset>" }
    };

    const goodAudit = await analyzeSite("https://good.example", {
      safeFetchFn: async (u) => goodFixtures[u] || { status: 404, text: "" }
    });

    assert.equal(goodAudit.checks.length, 26);
    assert.equal(goodAudit.pillars.length, 5);
    assert.ok(goodAudit.score >= 90, `Expected >= 90, got ${goodAudit.score}`);
    assert.equal(goodAudit.grade, "A");

    const spaFixtures = {
      "https://spa.example/": {
        status: 200,
        url: "https://spa.example/",
        latencyMs: 300,
        headers: new Headers(),
        text: `<!doctype html><html><head><title>App</title></head><body><div id="root"></div><script src="/a.js"></script><script src="/b.js"></script><script src="/c.js"></script><script src="/d.js"></script><script src="/e.js"></script></body></html>`
      },
      "https://spa.example/robots.txt": { status: 200, text: "User-agent: *\nDisallow: /" }
    };

    const spaAudit = await analyzeSite("https://spa.example", {
      safeFetchFn: async (u) => spaFixtures[u] || { status: 404, text: "" }
    });
    assert.equal(spaAudit.stats.isSpaShell, true);
    assert.ok(spaAudit.score < 35, `Expected < 35 for blocked SPA, got ${spaAudit.score}`);
    assert.equal(spaAudit.grade, "F");
  });

  it("rejects HTML SPA-fallback responses on /robots.txt", async () => {
    const htmlRobotsFixtures = {
      "https://spafallback.example/": {
        status: 200,
        url: "https://spafallback.example/",
        latencyMs: 100,
        headers: new Headers(),
        text: `<!doctype html><html><head><title>App</title><a href="https://github.com/spafallback">GitHub</a></head><body><div id="root"></div><script src="/a.js"></script><script src="/b.js"></script><script src="/c.js"></script><script src="/d.js"></script><script src="/e.js"></script></body></html>`
      },
      "https://spafallback.example/robots.txt": {
        status: 200,
        text: "<!doctype html><html><head><title>App</title></head><body><div id='root'></div></body></html>"
      }
    };
    const audit = await analyzeSite("https://spafallback.example", {
      safeFetchFn: async (u) => htmlRobotsFixtures[u] || { status: 404, text: "" }
    });
    assert.equal(audit.discovery.hasRobots, false);
    assert.equal(audit.discovery.robotsReturnedHtml, true);
    const robotsCheck = audit.checks.find((c) => c.id === "bot-robots-present");
    assert.equal(robotsCheck.status, "fail");
    assert.equal(robotsCheck.earned, 0);
    assert.ok(robotsCheck.explanation.includes("SPA fallback"));
    assert.equal(audit.checks.find((c) => c.id === "disc-llms-full").earned, 0);
    assert.equal(audit.checks.find((c) => c.id === "schema-sameas").earned, 0);
    assert.equal(audit.checks.find((c) => c.id === "schema-jsonld-valid").status, "fail");
    assert.deepEqual(audit.sameAsCandidates, ["https://github.com/spafallback"]);
  });
});

describe("Fix Pack Generator & ZIP Stream", () => {
  it("generates all 8 files with SoftwareApplication schema, clean robots files, and PK zip bytes", async () => {
    const mockScan = {
      scanId: "test-scan-1",
      scannedAt: "2026-12-11T12:00:00Z",
      url: "https://acme.example/",
      origin: "https://acme.example",
      domain: "acme.example",
      brandName: "Acme",
      title: "Acme — Fast Ops",
      metaDesc: "Acme automates ops workflows.",
      score: 62,
      grade: "D",
      pillars: [{ name: "AI Crawler Access", score: 20, max: 25, percent: 80 }],
      checks: [
        { id: "c1", pillar: "AI Crawler Access", title: "Sample Pass", weight: 5, earned: 5, status: "pass", explanation: "OK", fix: "" },
        { id: "c2", pillar: "AI Discovery Files", title: "Sample Fail", weight: 7, earned: 0, status: "fail", explanation: "Missing", fix: "Add file" }
      ],
      botAudit: { bots: [{ name: "OAI-SearchBot", vendor: "OpenAI", role: "AI Search", status: "allowed", matchedRule: null }] },
      stats: { wordCount: 220, isSpaShell: false, titleTooShort: true, descTooShort: true },
      homeDigest: {
        url: "https://acme.example/",
        title: "Acme — Fast Ops",
        description: "Acme automates ops workflows.",
        h1: "Fast Ops",
        headings: ["Pricing"],
        snippet: "Real homepage body text explaining how Acme automates daily ops workflows."
      },
      sameAsCandidates: ["https://github.com/acme"],
      internalLinks: [{ url: "https://acme.example/pricing" }],
      sitemapUrls: []
    };

    const bundle = await generateFixPack(mockScan, {
      whiteLabel: { agencyName: "NorthStar SEO", agencyUrl: "https://northstar.test", clientName: "Acme Corp" },
      safeFetchFn: async () => ({
        status: 200,
        text: "<html><head><title>Pricing</title></head><body><main><h1>Pricing</h1><h2>How much does it cost?</h2><p>Starts at 19 EUR.</p></main></body></html>"
      })
    });

    assert.deepEqual(Object.keys(bundle.files).sort(), [
      "IMPLEMENTATION-GUIDE.md",
      "audit-report.html",
      "llms-full.txt",
      "llms.txt",
      "robots-citations-only.txt",
      "robots-open.txt",
      "schema-markup.html",
      "sitemap.xml"
    ]);
    assert.ok(bundle.files["audit-report.html"].includes("NorthStar SEO"));
    assert.ok(bundle.files["audit-report.html"].includes("Acme Corp"));
    assert.ok(bundle.files["audit-report.html"].indexOf("Sample Fail") < bundle.files["audit-report.html"].indexOf("Sample Pass"));
    assert.ok(bundle.files["llms-full.txt"].includes("Real homepage body text explaining how Acme"));
    assert.ok(!bundle.files["llms-full.txt"].includes("Generated by CiteReady"));
    assert.ok(bundle.files["robots-open.txt"].includes("Disallow: /api/"));
    assert.ok(bundle.files["robots-citations-only.txt"].includes("User-agent: GPTBot\nDisallow: /"));
    assert.ok(bundle.files["sitemap.xml"].includes("<loc>https://acme.example/</loc>"));
    assert.ok(bundle.files["schema-markup.html"].includes('<link rel="canonical"'));
    assert.ok(bundle.files["schema-markup.html"].includes('property="og:title"'));

    const jsonMatch = bundle.files["schema-markup.html"].match(/<script type="application\/ld\+json">\n([\s\S]*?)\n<\/script>/);
    assert.ok(jsonMatch);
    assert.ok(!jsonMatch[1].includes("YOUR-HANDLE"));
    const parsedSchema = JSON.parse(jsonMatch[1]);
    assert.equal(parsedSchema["@context"], "https://schema.org");
    assert.deepEqual(parsedSchema["@graph"][0].sameAs, ["https://github.com/acme"]);
    assert.ok(parsedSchema["@graph"].some((node) => node["@type"] === "SoftwareApplication"));

    const chunks = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk);
        cb();
      }
    });
    await streamFixPackZip(bundle, sink);
    const zipBuffer = Buffer.concat(chunks);
    assert.ok(zipBuffer.length > 500);
    assert.equal(zipBuffer.subarray(0, 2).toString("utf8"), "PK");
  });

  it("uses template filenames for unconfigured SPAs, omits hardcoded canonical, and fills cleanly with spaContext", async () => {
    const spaScan = {
      scanId: "spa-1",
      scannedAt: "2026-12-11T12:00:00Z",
      url: "https://spa.example/",
      origin: "https://spa.example",
      domain: "spa.example",
      brandName: "SpaApp",
      title: "SpaApp",
      metaDesc: "SpaApp organizes bills.",
      score: 30,
      grade: "F",
      pillars: [{ name: "Content Extractability & SSR", score: 0, max: 20, percent: 0 }],
      checks: [],
      botAudit: { bots: [] },
      stats: { wordCount: 0, isSpaShell: true, titleTooShort: true, descTooShort: true },
      homeDigest: { url: "https://spa.example/", title: "SpaApp", description: "SpaApp organizes bills.", h1: "", headings: [], snippet: "" },
      sameAsCandidates: [],
      internalLinks: [],
      sitemapUrls: []
    };

    const templateBundle = await generateFixPack(spaScan, { safeFetchFn: async () => ({ status: 404, text: "" }) });
    assert.ok("llms.template.txt" in templateBundle.files);
    assert.ok("llms-full.template.txt" in templateBundle.files);
    assert.ok(!("llms.txt" in templateBundle.files));
    assert.ok(!templateBundle.files["schema-markup.html"].includes('<link rel="canonical"'));
    assert.ok(templateBundle.files["schema-markup.html"].includes("IMPORTANT FOR SPAs"));
    assert.ok(templateBundle.files["IMPLEMENTATION-GUIDE.md"].includes("Step 0 (High Priority): Fix Empty JS Shell"));

    const filledBundle = await generateFixPack(spaScan, {
      safeFetchFn: async () => ({ status: 404, text: "" }),
      spaContext: {
        routes: "/pricing, /privacy, /terms",
        summary: "SpaApp automatically saves utility bills straight into your Google Drive.",
        pricing: "Free tier, Pro 9 EUR/mo"
      }
    });
    assert.ok("llms.txt" in filledBundle.files);
    assert.ok("llms-full.txt" in filledBundle.files);
    assert.ok(!filledBundle.files["llms.txt"].includes("[Target customer"));
    assert.ok(filledBundle.files["sitemap.xml"].includes("<loc>https://spa.example/pricing</loc>"));
    assert.ok(filledBundle.files["sitemap.xml"].includes("<loc>https://spa.example/privacy</loc>"));
    assert.ok(filledBundle.files["llms-full.txt"].includes("Google Drive"));
    assert.ok(!filledBundle.files["llms-full.txt"].includes("Generated by CiteReady"));
  });
});

describe("Express API Integration", () => {
  it("serves health, waitlist, webhook license issuance, and authorized ZIP download", async () => {
    const storePath = makeTempStore();
    const webhookSecret = Buffer.from("super-secret-signing-key-32bytes!").toString("base64");

    const mockScanResult = {
      scanId: "scan-123",
      scannedAt: "2026-12-11T12:00:00Z",
      url: "https://demo.example/",
      origin: "https://demo.example",
      domain: "demo.example",
      brandName: "Demo",
      title: "Demo",
      metaDesc: "Demo site description.",
      httpStatus: 200,
      latencyMs: 50,
      score: 70,
      grade: "C",
      pillars: [{ name: "AI Crawler Access", score: 25, max: 25, percent: 100 }],
      checks: [],
      criticalIssues: [],
      botAudit: { bots: [], blockedCount: 0, sitemaps: [] },
      discovery: { hasRobots: true, hasLlmsTxt: false, hasLlmsFull: false, hasSitemap: false, sitemapUrlsCount: 0 },
      stats: { wordCount: 200, h1Count: 1, h2Count: 2, jsonLdCount: 0, jsonLdTypes: [], isSpaShell: false },
      internalLinks: [],
      sitemapUrls: [],
      previews: { llmsTxt: "# Demo", jsonLd: "{}" }
    };

    const app = createApp({
      storePath,
      env: {
        POLAR_WEBHOOK_SECRET: `whsec_${webhookSecret}`,
        POLAR_AGENCY_PRODUCT_ID: "prod_agency",
        CITEREADY_DEV_MODE: "false"
      },
      analyzeFn: async () => mockScanResult,
      generatePackFn: async (scan) => ({
        domain: scan.domain,
        crawledCount: 1,
        files: { "llms.txt": "# Demo\n" }
      })
    });

    const server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const health = await fetch(`${baseUrl}/health`);
      assert.equal(health.status, 200);

      const wlRes = await fetch(`${baseUrl}/api/waitlist`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "founder@demo.example", domain: "demo.example", tier: "solo" })
      });
      assert.equal(wlRes.status, 200);

      const scanRes = await fetch(`${baseUrl}/api/scan`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://demo.example" })
      });
      assert.equal(scanRes.status, 200);
      const scanJson = await scanRes.json();
      assert.equal(scanJson.scanId, "scan-123");

      // Unauthorized download should fail with 401
      const unauthDl = await fetch(`${baseUrl}/api/fixpack/download`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ licenseKey: "BAD-KEY", scanId: "scan-123" })
      });
      assert.equal(unauthDl.status, 401);

      // Issue license via signed Polar webhook
      const payload = JSON.stringify({
        type: "order.paid",
        data: { product_id: "prod_agency", customer_email: "buyer@agency.example" }
      });
      const msgId = "msg_1";
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = crypto
        .createHmac("sha256", Buffer.from(webhookSecret, "base64"))
        .update(`${msgId}.${ts}.${payload}`)
        .digest("base64");

      const hookRes = await fetch(`${baseUrl}/api/webhooks/polar`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "webhook-id": msgId,
          "webhook-timestamp": ts,
          "webhook-signature": `v1,${sig}`
        },
        body: payload
      });
      assert.equal(hookRes.status, 200);
      const hookJson = await hookRes.json();
      assert.equal(hookJson.handled, true);
      assert.equal(hookJson.license.tier, "agency");
      assert.equal(hookJson.license.creditsRemaining, 10);

      // Authorized ZIP download using issued key
      const dlRes = await fetch(`${baseUrl}/api/fixpack/download`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ licenseKey: hookJson.license.key, scanId: "scan-123" })
      });
      assert.equal(dlRes.status, 200);
      const buf = Buffer.from(await dlRes.arrayBuffer());
      assert.equal(buf.subarray(0, 2).toString("utf8"), "PK");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("validates and persists Polar license keys using organization_id", async () => {
    const storePath = makeTempStore();
    let apiCalls = 0;
    const mockFetch = async () => {
      apiCalls += 1;
      return {
        ok: true,
        json: async () => ({ status: "granted", benefit_id: "ben_agency" })
      };
    };

    const env = {
      POLAR_ORGANIZATION_ID: "org_123",
      POLAR_AGENCY_BENEFIT_ID: "ben_agency"
    };

    const first = await verifyLicenseKey("cr-agy-test1234", env, storePath, mockFetch);
    assert.equal(first.valid, true);
    assert.equal(first.license.key, "CR-AGY-TEST1234");
    assert.equal(first.license.tier, "agency");
    assert.equal(first.license.creditsRemaining, 10);
    assert.equal(apiCalls, 1);

    const second = await verifyLicenseKey("CR-AGY-TEST1234", env, storePath, mockFetch);
    assert.equal(second.valid, true);
    assert.equal(second.license.key, "CR-AGY-TEST1234");
    assert.equal(apiCalls, 1);
  });
});
