import * as cheerio from "cheerio";
import archiver from "archiver";
import { safeFetch } from "./ssrf.js";
import { AI_BOTS } from "./robots.js";

const PRIORITY_PATH_RE = /\/(pricing|plans|about|company|features|product|solutions|docs|documentation|faq|help|contact|blog|integrations)/i;

function sanitizeSpaContext(raw = {}) {
  const summary = String(raw.summary || "").replace(/\s+/g, " ").trim().slice(0, 600);
  const pricing = String(raw.pricing || "").replace(/\s+/g, " ").trim().slice(0, 180);
  const rawRoutes = Array.isArray(raw.routes)
    ? raw.routes
    : typeof raw.routes === "string"
      ? raw.routes.split(/[\n,]/)
      : [];

  const seen = new Set(["/"]);
  const routes = [];
  for (const r of rawRoutes) {
    let clean = String(r || "").trim();
    if (!clean) continue;
    if (!clean.startsWith("/")) clean = `/${clean}`;
    clean = clean.replace(/[#?].*$/, "").replace(/\/+$/, "") || "/";
    if (clean === "/" || seen.has(clean)) continue;
    if (!/^\/[a-z0-9\-._~/]+$/i.test(clean)) continue;
    seen.add(clean);
    routes.push(clean);
    if (routes.length >= 14) break;
  }

  return { routes, summary, pricing };
}

function pickPagesToCrawl(scanResult, maxPages = 15) {
  const candidates = [];
  const seen = new Set([scanResult.origin, `${scanResult.origin}/`, scanResult.url]);

  const pushCandidate = (url, priority = 0) => {
    try {
      const u = new URL(url);
      u.hash = "";
      const key = u.toString();
      if (seen.has(key)) return;
      if (/\.(png|jpe?g|gif|webp|svg|ico|pdf|zip|css|js|xml|woff2?)$/i.test(u.pathname)) return;
      seen.add(key);
      const boost = PRIORITY_PATH_RE.test(u.pathname) ? 10 : 0;
      candidates.push({ url: key, score: priority + boost });
    } catch {
      // ignore
    }
  };

  for (const link of scanResult.internalLinks || []) {
    pushCandidate(link.url, 5);
  }
  for (const smUrl of scanResult.sitemapUrls || []) {
    pushCandidate(smUrl, 2);
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates.slice(0, Math.max(0, maxPages - 1)).map((c) => c.url);
}

function extractPageDigest(url, html) {
  const $ = cheerio.load(html);
  const title = $("title").first().text().replace(/\s+/g, " ").trim() || url;
  const description = ($('meta[name="description"]').attr("content") || "").replace(/\s+/g, " ").trim();
  const h1 = $("h1").first().text().replace(/\s+/g, " ").trim();
  const headings = [];
  $("h2, h3").slice(0, 8).each((_, el) => {
    const t = $(el).text().replace(/\s+/g, " ").trim();
    if (t) headings.push(t);
  });

  $("script, style, noscript, svg, nav, footer, template").remove();
  const mainEl = $("main, article").first();
  const mainText = mainEl.text().replace(/\s+/g, " ").trim();
  const bodyText = $("body").text().replace(/\s+/g, " ").trim();
  const rawText = mainText.length >= 100 ? mainText : bodyText;
  const snippet = rawText.slice(0, 1800);

  return { url, title, description, h1, headings, snippet };
}

function classifyPage(url) {
  const p = new URL(url).pathname.toLowerCase();
  if (/\/(docs|documentation|guide|api|help)/.test(p)) return "Documentation & Guides";
  if (/\/(pricing|plans|features|product|solutions|integrations)/.test(p)) return "Product & Pricing";
  if (/\/(about|company|team|contact|privacy|terms)/.test(p)) return "Company & Trust";
  if (/\/(blog|articles|news|resources)/.test(p)) return "Articles & Resources";
  return "Key Pages";
}

function labelFromPath(routePath, brandName) {
  const slug = routePath.replace(/^\/+|\/+$/g, "").split("/").pop() || "Home";
  const words = slug.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  return `${brandName} ${words}`;
}

function isSpaOrThin(scanResult, pages) {
  const homeSnippet = (pages[0]?.snippet || "").trim();
  return Boolean(scanResult.stats?.isSpaShell) || (pages.length === 1 && homeSnippet.length < 120);
}

function buildLlmsContent(scanResult, pages, spaCtx, isTemplate) {
  const summaryText = spaCtx.summary || scanResult.metaDesc;
  const sections = new Map();
  for (const page of pages) {
    const sec = classifyPage(page.url);
    if (!sections.has(sec)) sections.set(sec, []);
    sections.get(sec).push(page);
  }

  const lines = [
    `# ${scanResult.brandName}`,
    "",
    `> ${summaryText}`,
    "",
    `Canonical URL: ${scanResult.origin}`,
    ""
  ];

  for (const [secName, secPages] of sections.entries()) {
    lines.push(`## ${secName}`);
    for (const p of secPages) {
      const fallbackText = p.h1 || (p.snippet && p.snippet !== p.description ? p.snippet.slice(0, 120) : "");
      const desc = p.description || fallbackText;
      lines.push(`- [${p.title}](${p.url})${desc ? `: ${desc}` : ""}`);
    }
    lines.push("");
  }

  if (spaCtx.summary || spaCtx.pricing) {
    lines.push("## Product & Pricing");
    if (spaCtx.summary) lines.push(`- Overview: ${spaCtx.summary}`);
    if (spaCtx.pricing) lines.push(`- Pricing: ${spaCtx.pricing}`);
    lines.push("");
  } else if (isTemplate) {
    lines.push("## Product & Pricing (Fill before uploading)");
    lines.push(`- Overview: ${scanResult.metaDesc}`);
    lines.push("- Who it is for: [Target customer or team]");
    lines.push("- Pricing: [Free tier / monthly or one-time pricing]");
    lines.push("- Data & Privacy: [Key security or privacy guarantee]");
    lines.push("");
  }

  return lines.join("\n").trim() + "\n";
}

function buildLlmsFullContent(scanResult, pages, spaCtx, isTemplate) {
  const summaryText = spaCtx.summary || scanResult.metaDesc;
  const lines = [
    `# ${scanResult.brandName} — Full AI Context Digest`,
    "",
    `> ${summaryText}`,
    "",
    `Source: ${scanResult.origin}`,
    ""
  ];

  if (spaCtx.summary) {
    lines.push("## Overview");
    lines.push(spaCtx.summary);
    lines.push("");
    if (spaCtx.pricing) {
      lines.push("## Pricing");
      lines.push(spaCtx.pricing);
      lines.push("");
    }
    if (pages.length > 1) {
      lines.push("## Public Routes");
      for (const p of pages) {
        lines.push(`- ${p.title}: ${p.url}`);
      }
      lines.push("");
    }
  } else if (isTemplate) {
    lines.push("Fill in the sections below and rename this file to llms-full.txt before uploading.");
    lines.push("");
    lines.push("## Overview");
    lines.push(scanResult.metaDesc);
    lines.push("");
    lines.push("## How It Works");
    lines.push("1. [Step 1 — how a new user gets started]");
    lines.push("2. [Step 2 — core workflow]");
    lines.push("3. [Step 3 — outcome]");
    lines.push("");
    lines.push("## Pricing");
    lines.push("- [Plan name]: [Price and included limits]");
    lines.push("");
    lines.push("## Common Questions");
    lines.push(`- What does ${scanResult.brandName} do? ${scanResult.metaDesc}`);
    lines.push("- How is user data handled? [Brief privacy/security answer]");
    lines.push("");
  } else {
    for (const p of pages) {
      lines.push(`---`);
      lines.push(`## ${p.title}`);
      lines.push(`URL: ${p.url}`);
      if (p.description) lines.push(`Summary: ${p.description}`);
      if (p.headings.length > 0) lines.push(`Sections: ${p.headings.join(" | ")}`);
      lines.push("");
      const bodyOut = p.snippet && p.snippet !== p.description
        ? p.snippet
        : "No additional body text beyond page summary.";
      lines.push(bodyOut);
      lines.push("");
    }
  }

  return lines.join("\n").trim() + "\n";
}

function buildRobotsOpen(scanResult) {
  return [
    "User-agent: *",
    "Allow: /",
    "",
    ...AI_BOTS.map((b) => `User-agent: ${b.name}\nAllow: /`),
    "",
    "# Uncomment to keep private application routes out of crawlers:",
    "# Disallow: /api/",
    "# Disallow: /auth/",
    "# Disallow: /admin/",
    "",
    `Sitemap: ${scanResult.origin}/sitemap.xml`,
    ""
  ].join("\n");
}

function buildRobotsCitationsOnly(scanResult) {
  const searchBots = AI_BOTS.filter((b) => b.criticalForSearch).map((b) => b.name);
  const trainingBots = AI_BOTS.filter((b) => !b.criticalForSearch).map((b) => b.name);

  return [
    "User-agent: *",
    "Allow: /",
    "",
    "# Allow AI Search & Citation bots",
    ...searchBots.map((name) => `User-agent: ${name}\nAllow: /`),
    "",
    "# Block AI Model Training crawlers",
    ...trainingBots.map((name) => `User-agent: ${name}\nDisallow: /`),
    "",
    "# Uncomment to keep private application routes out of crawlers:",
    "# Disallow: /api/",
    "# Disallow: /auth/",
    "# Disallow: /admin/",
    "",
    `Sitemap: ${scanResult.origin}/sitemap.xml`,
    ""
  ].join("\n");
}

function buildSuggestedTitle(scanResult, spaCtx) {
  const rawTitle = (scanResult.title || scanResult.brandName || "").trim();
  if (!scanResult.stats?.titleTooShort && rawTitle.length >= 25) {
    return rawTitle;
  }
  const sourceDesc = (spaCtx.summary || scanResult.metaDesc || "").replace(/[.|].*$/, "").trim();
  if (sourceDesc && !sourceDesc.toLowerCase().startsWith("official website for")) {
    const words = sourceDesc.split(/\s+/);
    let candidate = "";
    for (const w of words) {
      const next = candidate ? `${candidate} ${w}` : w;
      if (next.length > 56) break;
      candidate = next;
    }
    if (!candidate) candidate = words[0].slice(0, 56);
    if (!candidate.toLowerCase().includes(scanResult.brandName.toLowerCase())) {
      const prefixed = `${scanResult.brandName} — ${candidate}`;
      return prefixed.length <= 60 ? prefixed : candidate;
    }
    return candidate;
  }
  return `${scanResult.brandName} — AI-Ready Web Platform`;
}

function buildSchemaMarkupHtml(scanResult, pages, spaCtx = {}) {
  const isSpa = Boolean(scanResult.stats?.isSpaShell);
  const faqQuestions = [];
  for (const p of pages) {
    for (const h of p.headings) {
      if (h.endsWith("?") && faqQuestions.length < 5) {
        faqQuestions.push({
          "@type": "Question",
          name: h,
          acceptedAnswer: {
            "@type": "Answer",
            text: `Visit ${p.url} for full details from ${scanResult.brandName}.`
          }
        });
      }
    }
  }

  const effectiveDesc = spaCtx.summary || scanResult.metaDesc;
  const suggestedTitle = buildSuggestedTitle(scanResult, spaCtx);

  const orgNode = {
    "@type": "Organization",
    "@id": `${scanResult.origin}/#organization`,
    name: scanResult.brandName,
    url: scanResult.origin,
    description: effectiveDesc
  };

  if (Array.isArray(scanResult.sameAsCandidates) && scanResult.sameAsCandidates.length > 0) {
    orgNode.sameAs = scanResult.sameAsCandidates;
  }

  const appNode = {
    "@type": "SoftwareApplication",
    "@id": `${scanResult.origin}/#software`,
    name: scanResult.brandName,
    url: scanResult.origin,
    applicationCategory: "WebApplication",
    operatingSystem: "Web",
    description: effectiveDesc,
    publisher: { "@id": `${scanResult.origin}/#organization` }
  };

  if (spaCtx.pricing) {
    appNode.offers = {
      "@type": "Offer",
      description: spaCtx.pricing
    };
  }

  const graph = [
    orgNode,
    {
      "@type": "WebSite",
      "@id": `${scanResult.origin}/#website`,
      url: scanResult.origin,
      name: suggestedTitle,
      publisher: { "@id": `${scanResult.origin}/#organization` }
    },
    appNode
  ];

  if (faqQuestions.length > 0) {
    graph.push({
      "@type": "FAQPage",
      mainEntity: faqQuestions
    });
  }

  const jsonPayload = JSON.stringify({ "@context": "https://schema.org", "@graph": graph }, null, 2);
  const lines = [
    `<!-- Recommended Metadata & JSON-LD for ${scanResult.domain} -->`
  ];

  if (isSpa) {
    lines.push(
      `<!-- IMPORTANT FOR SPAs: Do NOT hardcode a root canonical tag into a shared index.html!`,
      `     Hardcoding root canonical tells search engines that /pricing, /privacy, and /terms are duplicates of /.`,
      `     Inject route-specific canonical URLs dynamically per route via your router or edge worker. -->`
    );
  } else {
    lines.push(`<link rel="canonical" href="${escHtml(scanResult.url || `${scanResult.origin}/`)}" />`);
  }

  if (scanResult.stats?.titleTooShort || scanResult.stats?.descTooShort) {
    lines.push(
      `<!-- Audit recommended a 40-60 char <title> and 110-155 char <meta name="description">; review the expanded tags below: -->`,
      `<title>${escHtml(suggestedTitle)}</title>`,
      `<meta name="description" content="${escHtml(effectiveDesc)}" />`
    );
  }

  lines.push(
    `<meta property="og:title" content="${escHtml(suggestedTitle)}" />`,
    `<meta property="og:description" content="${escHtml(effectiveDesc)}" />`,
    `<meta property="og:url" content="${escHtml(scanResult.url || `${scanResult.origin}/`)}" />`,
    `<meta property="og:type" content="website" />`,
    `<script type="application/ld+json">`,
    jsonPayload,
    `</script>`
  );

  if (!orgNode.sameAs) {
    lines.push(
      `<!-- Optional: once you have official LinkedIn/X/GitHub profiles, add "sameAs": ["https://..."] to the Organization block above -->`
    );
  }
  lines.push("");
  return lines.join("\n");
}

function buildSitemapXml(scanResult, pages) {
  const today = new Date().toISOString().slice(0, 10);
  const seen = new Set();
  const urls = [];

  for (const p of pages) {
    if (p.url && !seen.has(p.url)) {
      seen.add(p.url);
      urls.push(p.url);
    }
  }
  if (urls.length === 0) {
    urls.push(scanResult.url || `${scanResult.origin}/`);
  }

  const entries = urls
    .map(
      (u) => `  <url>\n    <loc>${escHtml(u)}</loc>\n    <lastmod>${today}</lastmod>\n  </url>`
    )
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</urlset>\n`;
}

function escHtml(str) {
  return String(str || "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  }[c]));
}

export function buildAuditReportHtml(scanResult, whiteLabel = {}) {
  const agencyName = (whiteLabel.agencyName || "").trim() || "CiteReady by Cairn Digital";
  const agencyUrl = (whiteLabel.agencyUrl || "").trim();
  const clientName = (whiteLabel.clientName || "").trim() || scanResult.brandName;

  const statusOrder = { fail: 0, warn: 1, pass: 2 };
  const sortedChecks = [...scanResult.checks].sort(
    (a, b) => (statusOrder[a.status] ?? 3) - (statusOrder[b.status] ?? 3) || (b.weight - b.earned) - (a.weight - a.earned)
  );

  const searchBots = scanResult.botAudit.bots.filter((b) => b.criticalForSearch);
  const trainingBots = scanResult.botAudit.bots.filter((b) => !b.criticalForSearch);

  const spaBanner = scanResult.stats?.isSpaShell
    ? `<div class="alert-spa">
        <strong>Action Required: Client-Side JavaScript Shell Detected</strong>
        <div>Your server returned ${scanResult.stats.wordCount} readable words in initial HTML. AI search crawlers that do not execute client-side JavaScript see a blank page. Pre-render or server-render your landing pages (see Step 0 in IMPLEMENTATION-GUIDE.md).</div>
      </div>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>AI Search (GEO) Readiness Audit — ${escHtml(clientName)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #0f172a; margin: 0; padding: 36px; line-height: 1.55; background: #fff; }
    .container { max-width: 920px; margin: 0 auto; }
    .top { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #0d6e6e; padding-bottom: 16px; margin-bottom: 22px; }
    .score-box { text-align: right; }
    .score { font-size: 40px; font-weight: 800; line-height: 1; color: #0f172a; }
    .grade { font-size: 13px; font-weight: 700; padding: 4px 11px; border-radius: 6px; background: #0d6e6e; color: #fff; display: inline-block; margin-top: 6px; }
    h1 { margin: 4px 0; font-size: 24px; }
    h2 { font-size: 16.5px; margin: 28px 0 10px; border-bottom: 1px solid #e2e8f0; padding-bottom: 6px; color: #0f172a; }
    .meta { color: #475569; font-size: 13px; }
    .alert-spa { background: #fff1f2; border: 1px solid #fecdd3; border-left: 4px solid #be123c; border-radius: 8px; padding: 14px 16px; margin-bottom: 20px; font-size: 13.5px; color: #881337; }
    .alert-spa strong { display: block; margin-bottom: 4px; font-size: 14px; }
    .pillars { display: grid; grid-template-columns: repeat(5, 1fr); gap: 10px; margin: 16px 0 22px; }
    .pillar { border: 1px solid #e2e8f0; border-radius: 8px; padding: 11px; background: #f8fafc; }
    .pillar-name { font-size: 11px; color: #475569; font-weight: 600; }
    .pillar-val { font-size: 18px; font-weight: 700; margin-top: 4px; color: #0f172a; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 8px; }
    th, td { border-bottom: 1px solid #e2e8f0; padding: 9px 8px; text-align: left; vertical-align: top; }
    th { font-size: 11.5px; color: #475569; font-weight: 600; background: #f8fafc; }
    .pill { font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 6px; display: inline-block; }
    .pass { background: #f0fdf4; color: #15803d; }
    .warn { background: #fffbeb; color: #b45309; }
    .fail, .blocked { background: #fff1f2; color: #be123c; }
    .allowed, .default-allowed { background: #f0fdf4; color: #15803d; }
    @media print { body { padding: 16px; } .no-print { display: none; } }
  </style>
</head>
<body>
  <div class="container">
    <div class="no-print" style="background:#ecfdf8;border:1px solid #b7e4da;padding:10px 14px;border-radius:8px;margin-bottom:18px;font-size:13px;display:flex;justify-content:space-between;align-items:center;">
      <span>Save as PDF: click <strong>Print / Save PDF</strong> in your browser (Ctrl+P / Cmd+P).</span>
      <button onclick="window.print()" style="background:#0d6e6e;color:#fff;border:none;padding:7px 14px;border-radius:6px;cursor:pointer;font-weight:600;">Print / Save PDF</button>
    </div>

    <div class="top">
      <div>
        <div class="meta">Prepared by ${escHtml(agencyName)}${agencyUrl ? ` (${escHtml(agencyUrl)})` : ""}</div>
        <h1>AI Search Readiness Audit: ${escHtml(clientName)}</h1>
        <div class="meta">Target URL: ${escHtml(scanResult.url)} · Audited: ${escHtml(scanResult.scannedAt.slice(0, 10))}</div>
      </div>
      <div class="score-box">
        <div class="score">${scanResult.score}/100</div>
        <div class="grade">Grade ${escHtml(scanResult.grade)}</div>
      </div>
    </div>

    ${spaBanner}

    <div class="pillars">
      ${scanResult.pillars.map((p) => `
        <div class="pillar">
          <div class="pillar-name">${escHtml(p.name)}</div>
          <div class="pillar-val">${p.score} / ${p.max}</div>
        </div>
      `).join("")}
    </div>

    <h2>AI Search &amp; Citation Crawlers</h2>
    <table>
      <thead><tr><th>Crawler</th><th>Company</th><th>Role</th><th>Status</th><th>Matched Rule</th></tr></thead>
      <tbody>
        ${searchBots.map((b) => `
          <tr>
            <td><strong>${escHtml(b.name)}</strong></td>
            <td>${escHtml(b.vendor)}</td>
            <td>${escHtml(b.role)}</td>
            <td><span class="pill ${escHtml(b.status)}">${escHtml(b.status)}</span></td>
            <td>${escHtml(b.matchedRule || "Default allow")}</td>
          </tr>
        `).join("")}
      </tbody>
    </table>

    <h2>AI Model Training Crawlers</h2>
    <table>
      <thead><tr><th>Crawler</th><th>Company</th><th>Role</th><th>Status</th><th>Matched Rule</th></tr></thead>
      <tbody>
        ${trainingBots.map((b) => `
          <tr>
            <td><strong>${escHtml(b.name)}</strong></td>
            <td>${escHtml(b.vendor)}</td>
            <td>${escHtml(b.role)}</td>
            <td><span class="pill ${escHtml(b.status)}">${escHtml(b.status)}</span></td>
            <td>${escHtml(b.matchedRule || "Default allow")}</td>
          </tr>
        `).join("")}
      </tbody>
    </table>

    <h2>26-Check Action Plan (Failing Items First)</h2>
    <table>
      <thead><tr><th>Status</th><th>Check</th><th>Finding</th><th>Recommended Fix</th></tr></thead>
      <tbody>
        ${sortedChecks.map((c) => `
          <tr>
            <td><span class="pill ${escHtml(c.status)}">${escHtml(c.status.toUpperCase())}</span></td>
            <td><strong>${escHtml(c.title)}</strong><div class="meta">${escHtml(c.pillar)} (${c.earned}/${c.weight})</div></td>
            <td>${escHtml(c.explanation)}</td>
            <td>${c.status === "pass" ? "No action needed" : escHtml(c.fix)}</td>
          </tr>
        `).join("")}
      </tbody>
    </table>
  </div>
</body>
</html>`;
}

function buildImplementationGuide(scanResult, pages, isTemplate) {
  const spaSection = isSpaOrThin(scanResult, pages)
    ? `## Step 0 (High Priority): Fix Empty JS Shell Detected on Your Site
Your homepage returned only **${scanResult.stats?.wordCount ?? 0} visible words** in raw HTML because the page renders via client-side JavaScript. AI search bots that do not run browser JavaScript see a mostly blank page.

- **Vite / React SPA:** Pre-render your public marketing routes at build time (using \`vite-plugin-prerender\` / \`prerender-spa-plugin\`), or serve a static HTML landing page at \`/\` while keeping the logged-in app on \`/app\`.
- **Next.js / Nuxt / Astro:** Use Server-Side Rendering (SSR) or Static Site Generation (SSG) for your public marketing pages so \`<h1>\`, copy, and pricing exist in initial HTML.

---

`
    : "";

  const llmsFilename = isTemplate ? "llms.template.txt" : "llms.txt";
  const llmsFullFilename = isTemplate ? "llms-full.template.txt" : "llms-full.txt";
  const templateAction = isTemplate
    ? `\n**Important:** Fill in the bracketed lines in \`${llmsFilename}\` and \`${llmsFullFilename}\`, then **rename them to \`llms.txt\` and \`llms-full.txt\`** before uploading so unfinished brackets never go live.\n`
    : "";

  return `# CiteReady Fix Pack Implementation Guide — ${scanResult.domain}

Generated: ${new Date().toISOString().slice(0, 10)}
Pages Included: ${pages.length}
Current Score: ${scanResult.score}/100 (Grade ${scanResult.grade})

## What Is Inside This 8-File Fix Pack
1. \`${llmsFilename}\` — Curated Markdown index for ChatGPT, Claude, and Perplexity agents.
2. \`${llmsFullFilename}\` — Full plain-Markdown context digest.
3. \`robots-open.txt\` — Clean \`robots.txt\` allowing all 14 AI crawlers.
4. \`robots-citations-only.txt\` — Clean \`robots.txt\` allowing AI Search/Citation bots while blocking AI training bots.
5. \`sitemap.xml\` — Valid XML sitemap listing your discovered URLs.
6. \`schema-markup.html\` — OpenGraph metadata, title/description guidance, and JSON-LD (\`Organization\`, \`WebSite\`, \`SoftwareApplication\`).
7. \`audit-report.html\` — Full 26-check visual executive report sorted by priority (Print -> Save as PDF).
8. \`IMPLEMENTATION-GUIDE.md\` — This checklist.

---

${spaSection}## Step 1: Deploy \`llms.txt\`, \`llms-full.txt\`, and \`sitemap.xml\` (5 minutes)${templateAction}
Upload these files so they are accessible at:
- \`${scanResult.origin}/llms.txt\`
- \`${scanResult.origin}/llms-full.txt\`
- \`${scanResult.origin}/sitemap.xml\`

### Platform Shortcuts
- **Next.js / React / Vite / Astro:** Place these files in your \`public/\` folder and redeploy.
- **Static / Cloudflare Pages / Netlify / Vercel:** Place in your publish root (\`public/\` or \`dist/\`).
- **WordPress:** Upload via SFTP/File Manager to your site root (\`public_html/\`).

## Step 2: Choose & Upload \`robots.txt\` (2 minutes)
Pick **one** file:
- \`robots-open.txt\` *(recommended for maximum AI visibility)*, **or**
- \`robots-citations-only.txt\` *(allows ChatGPT/Perplexity/Claude search citations, blocks training bots)*

Rename your chosen file to \`robots.txt\` (uncomment any \`/api/\`, \`/auth/\`, or \`/admin/\` exclusions if needed) and publish it at \`${scanResult.origin}/robots.txt\`. *(For SPAs: ensure your host serves \`/robots.txt\` as \`text/plain\` instead of falling back to \`index.html\`.)*

## Step 3: Add Metadata & Structured Data (3 minutes)
Open \`schema-markup.html\` and paste the metadata + \`<script type="application/ld+json">...</script>\` block inside your homepage \`<head>\`.

## Step 4: Re-Scan & Verify
Return to CiteReady and run a fresh scan on \`${scanResult.domain}\` to verify your updated score and AI bot matrix.

Need help? Email \`citeready@protonmail.com\`.
`;
}

/**
 * Crawls up to 15 same-origin pages and builds the complete 8-file Fix Pack.
 */
export async function generateFixPack(scanResult, options = {}) {
  const fetchHelper = options.safeFetchFn || safeFetch;
  const whiteLabel = options.whiteLabel || {};
  const spaCtx = sanitizeSpaContext(options.spaContext);

  const homeDigest = scanResult.homeDigest || {
    url: scanResult.url,
    title: scanResult.title || scanResult.brandName,
    description: scanResult.metaDesc,
    h1: scanResult.brandName,
    headings: [],
    snippet: ""
  };

  const extraUrls = pickPagesToCrawl(scanResult, 15);
  const pages = [homeDigest];
  const seenUrls = new Set([homeDigest.url, `${scanResult.origin}/`, scanResult.origin]);

  // Crawl discovered same-origin pages in batches of 4
  for (let i = 0; i < extraUrls.length; i += 4) {
    const batch = extraUrls.slice(i, i + 4);
    const results = await Promise.all(
      batch.map(async (u) => {
        try {
          const res = await fetchHelper(u, { timeoutMs: 5000 });
          if (res.status === 200 && res.text && /<html|<body|<title/i.test(res.text)) {
            return extractPageDigest(u, res.text);
          }
        } catch {
          // skip failed internal page
        }
        return null;
      })
    );
    for (const r of results) {
      if (r && !seenUrls.has(r.url)) {
        seenUrls.add(r.url);
        pages.push(r);
      }
    }
  }

  // Merge user-provided SPA routes into sitemap & llms.txt cleanly
  for (const routePath of spaCtx.routes) {
    const fullUrl = `${scanResult.origin}${routePath}`;
    if (!seenUrls.has(fullUrl)) {
      seenUrls.add(fullUrl);
      pages.push({
        url: fullUrl,
        title: labelFromPath(routePath, scanResult.brandName),
        description: "",
        h1: "",
        headings: [],
        snippet: ""
      });
    }
  }

  const isTemplate = isSpaOrThin(scanResult, pages) && !spaCtx.summary;
  const llmsKey = isTemplate ? "llms.template.txt" : "llms.txt";
  const llmsFullKey = isTemplate ? "llms-full.template.txt" : "llms-full.txt";

  return {
    domain: scanResult.domain,
    crawledCount: pages.length,
    isTemplate,
    files: {
      [llmsKey]: buildLlmsContent(scanResult, pages, spaCtx, isTemplate),
      [llmsFullKey]: buildLlmsFullContent(scanResult, pages, spaCtx, isTemplate),
      "robots-open.txt": buildRobotsOpen(scanResult),
      "robots-citations-only.txt": buildRobotsCitationsOnly(scanResult),
      "sitemap.xml": buildSitemapXml(scanResult, pages),
      "schema-markup.html": buildSchemaMarkupHtml(scanResult, pages, spaCtx),
      "audit-report.html": buildAuditReportHtml(scanResult, whiteLabel),
      "IMPLEMENTATION-GUIDE.md": buildImplementationGuide(scanResult, pages, isTemplate)
    }
  };
}

/**
 * Streams a Fix Pack bundle as a downloadable .zip archive to a writable stream.
 */
export function streamFixPackZip(bundle, writableStream) {
  return new Promise((resolve, reject) => {
    const archive = archiver("zip", { zlib: { level: 9 } });
    archive.on("error", reject);
    writableStream.on("close", resolve);
    writableStream.on("finish", resolve);
    archive.pipe(writableStream);

    for (const [filename, content] of Object.entries(bundle.files)) {
      archive.append(content, { name: filename });
    }
    archive.finalize();
  });
}
