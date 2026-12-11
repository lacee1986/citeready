import crypto from "node:crypto";
import * as cheerio from "cheerio";
import { safeFetch, normalizeUrl } from "./ssrf.js";
import { analyzeAiBots } from "./robots.js";

function gradeFromScore(score) {
  if (score >= 90) return "A";
  if (score >= 80) return "B";
  if (score >= 65) return "C";
  if (score >= 50) return "D";
  return "F";
}

function summarizeVisibleText($) {
  const clone = cheerio.load($.html());
  clone("script, style, noscript, svg, template").remove();
  const bodyText = clone("body").text().replace(/\s+/g, " ").trim();
  const words = bodyText ? bodyText.split(/\s+/).filter(Boolean) : [];
  return { bodyText, wordCount: words.length };
}

function parseJsonLd($) {
  const blocks = [];
  let invalidCount = 0;
  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).html() || "";
    if (!raw.trim()) return;
    try {
      const parsed = JSON.parse(raw);
      const items = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed["@graph"])
          ? parsed["@graph"]
          : [parsed];
      for (const item of items) {
        if (item && typeof item === "object") blocks.push(item);
      }
    } catch {
      invalidCount += 1;
    }
  });

  const types = new Set();
  let hasSameAs = false;
  for (const b of blocks) {
    const t = b["@type"];
    if (Array.isArray(t)) t.forEach((x) => types.add(String(x)));
    else if (t) types.add(String(t));
    if (Array.isArray(b.sameAs) && b.sameAs.length > 0) hasSameAs = true;
    if (typeof b.sameAs === "string" && b.sameAs.trim()) hasSameAs = true;
  }

  return {
    count: blocks.length,
    invalidCount,
    types: Array.from(types),
    hasSameAs
  };
}

function extractSitemapUrls(xmlText, baseOrigin) {
  if (!xmlText || !xmlText.includes("<loc")) return [];
  const matches = [];
  const regex = /<loc>\s*([^<\s]+)\s*<\/loc>/gi;
  let m;
  while ((m = regex.exec(xmlText)) !== null && matches.length < 40) {
    try {
      const u = new URL(m[1].trim());
      if (u.origin === baseOrigin) {
        matches.push(u.toString());
      }
    } catch {
      // Ignore invalid loc
    }
  }
  return matches;
}

function extractInternalLinks($, baseUrl) {
  const base = new URL(baseUrl);
  const seen = new Set();
  const links = [];
  $("a[href]").each((_, el) => {
    const href = ($(el).attr("href") || "").trim();
    const label = $(el).text().replace(/\s+/g, " ").trim();
    if (!href || href.startsWith("#") || href.startsWith("mailto:") || href.startsWith("tel:") || href.startsWith("javascript:")) {
      return;
    }
    try {
      const resolved = new URL(href, base);
      if (resolved.origin !== base.origin) return;
      resolved.hash = "";
      const clean = resolved.toString();
      if (/\.(png|jpe?g|gif|webp|svg|ico|pdf|zip|css|js|xml|woff2?)$/i.test(resolved.pathname)) return;
      if (!seen.has(clean)) {
        seen.add(clean);
        links.push({ url: clean, pathname: resolved.pathname.toLowerCase(), label });
      }
    } catch {
      // ignore invalid href
    }
  });
  return links;
}

const SOCIAL_HOST_RE = /^(?:www\.)?(linkedin\.com|x\.com|twitter\.com|github\.com|youtube\.com|instagram\.com)$/i;

function extractSocialLinks($, baseUrl) {
  const seen = new Set();
  const base = new URL(baseUrl);
  $("a[href]").each((_, el) => {
    const href = ($(el).attr("href") || "").trim();
    if (!href) return;
    try {
      const u = new URL(href, base);
      if ((u.protocol === "https:" || u.protocol === "http:") && SOCIAL_HOST_RE.test(u.hostname)) {
        u.hash = "";
        const clean = u.toString();
        if (!seen.has(clean) && seen.size < 6) {
          seen.add(clean);
        }
      }
    } catch {
      // ignore invalid href
    }
  });
  return Array.from(seen);
}

function extractHomepageDigest($, finalUrl, title, metaDesc) {
  const h1 = $("h1").first().text().replace(/\s+/g, " ").trim();
  const headings = [];
  $("h2, h3").slice(0, 10).each((_, el) => {
    const t = $(el).text().replace(/\s+/g, " ").trim();
    if (t) headings.push(t);
  });

  const clone = cheerio.load($.html());
  clone("script, style, noscript, svg, nav, footer, template").remove();
  const mainText = clone("main, article").first().text().replace(/\s+/g, " ").trim();
  const bodyText = clone("body").text().replace(/\s+/g, " ").trim();
  const bestText = mainText.length >= 100 ? mainText : bodyText;

  return {
    url: finalUrl,
    title: title || finalUrl,
    description: metaDesc,
    h1,
    headings,
    snippet: bestText.slice(0, 2200)
  };
}

function makeCheck(id, pillar, title, weight, status, explanation, fix) {
  const earned = status === "pass" ? weight : status === "warn" ? Math.round(weight * 0.5) : 0;
  return { id, pillar, title, weight, earned, status, explanation, fix };
}

function buildStarterLlmsTxt({ brandName, origin, summary, links }) {
  const topLinks = links
    .filter((l) => l.pathname !== "/" && l.label.length >= 2)
    .slice(0, 8);
  const lines = [
    `# ${brandName}`,
    "",
    `> ${summary}`,
    "",
    "## Core Pages",
    `- [Home](${origin}/): Main overview of ${brandName}`
  ];
  for (const link of topLinks) {
    lines.push(`- [${link.label.slice(0, 60)}](${link.url})`);
  }
  return lines.join("\n");
}

function buildStarterJsonLd({ brandName, origin, summary, title }) {
  const schema = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Organization",
        name: brandName,
        url: origin,
        description: summary
      },
      {
        "@type": "WebSite",
        name: title || brandName,
        url: origin
      }
    ]
  };
  return `<script type="application/ld+json">\n${JSON.stringify(schema, null, 2)}\n</script>`;
}

/**
 * Runs a complete 5-pillar, 26-check AI Search (GEO) readiness audit.
 */
export async function analyzeSite(rawInput, options = {}) {
  const fetchHelper = options.safeFetchFn || safeFetch;
  const normalized = normalizeUrl(rawInput);
  const origin = normalized.origin;
  const domain = normalized.hostname.replace(/^www\./, "");

  const homeRes = await fetchHelper(normalized.toString(), { timeoutMs: 9000 });
  if (homeRes.status >= 400 || !homeRes.text) {
    throw new Error(`Website returned HTTP ${homeRes.status || "error"} and could not be audited.`);
  }

  const finalUrl = new URL(homeRes.url || normalized.toString());
  const finalOrigin = finalUrl.origin;

  // Fetch discovery files in parallel (fail-tolerant)
  const [robotsRes, llmsRes, llmsFullRes, sitemapRes] = await Promise.all([
    fetchHelper(`${finalOrigin}/robots.txt`, { timeoutMs: 5000 }).catch(() => null),
    fetchHelper(`${finalOrigin}/llms.txt`, { timeoutMs: 5000 }).catch(() => null),
    fetchHelper(`${finalOrigin}/llms-full.txt`, { timeoutMs: 5000 }).catch(() => null),
    fetchHelper(`${finalOrigin}/sitemap.xml`, { timeoutMs: 5000 }).catch(() => null)
  ]);

  const robotsReturnedHtml = Boolean(
    robotsRes &&
    robotsRes.status === 200 &&
    /<!doctype html|<html\b/i.test(robotsRes.text)
  );
  const hasRobots = Boolean(
    robotsRes &&
    robotsRes.status === 200 &&
    robotsRes.text.trim().length > 0 &&
    !robotsReturnedHtml
  );
  const robotsText = hasRobots ? robotsRes.text : "";
  const botAudit = analyzeAiBots(robotsText, hasRobots);

  // If robots.txt lists a different Sitemap URL and default /sitemap.xml failed, try the first listed sitemap
  let effectiveSitemapRes = sitemapRes;
  if ((!effectiveSitemapRes || effectiveSitemapRes.status !== 200) && botAudit.sitemaps.length > 0) {
    const firstSitemap = botAudit.sitemaps[0];
    try {
      const candidate = await fetchHelper(firstSitemap, { timeoutMs: 5000 });
      if (candidate && candidate.status === 200) effectiveSitemapRes = candidate;
    } catch {
      // ignore
    }
  }

  const hasLlmsTxt = Boolean(
    llmsRes && llmsRes.status === 200 && llmsRes.text.trim().length > 20 && !/<!doctype html/i.test(llmsRes.text)
  );
  const llmsValidHeading = hasLlmsTxt && /^#\s+\S+/m.test(llmsRes.text);
  const hasLlmsFull = Boolean(
    llmsFullRes && llmsFullRes.status === 200 && llmsFullRes.text.trim().length > 50 && !/<!doctype html/i.test(llmsFullRes.text)
  );
  const hasSitemap = Boolean(
    effectiveSitemapRes && effectiveSitemapRes.status === 200 && /<(urlset|sitemapindex)/i.test(effectiveSitemapRes.text)
  );
  const sitemapUrls = hasSitemap ? extractSitemapUrls(effectiveSitemapRes.text, finalOrigin) : [];

  const $ = cheerio.load(homeRes.text);
  const title = $("title").first().text().replace(/\s+/g, " ").trim();
  const metaDesc = ($('meta[name="description"]').attr("content") || "").replace(/\s+/g, " ").trim();
  const metaRobots = ($('meta[name="robots"]').attr("content") || "").toLowerCase();
  const xRobotsTag = (homeRes.headers?.get?.("x-robots-tag") || "").toLowerCase();
  const canonicalHref = ($('link[rel="canonical"]').attr("href") || "").trim();
  const ogTitle = ($('meta[property="og:title"]').attr("content") || "").trim();
  const ogDesc = ($('meta[property="og:description"]').attr("content") || "").trim();

  const jsonLd = parseJsonLd($);
  const { bodyText, wordCount } = summarizeVisibleText($);
  const h1Count = $("h1").length;
  const h2Count = $("h2").length;
  const h3Count = $("h3").length;
  const hasSemanticMain = $("main, article").length > 0;
  const hasSemanticNav = $("header, nav").length > 0;
  const scriptCount = $("script").length;
  const htmlLength = Math.max(homeRes.text.length, 1);
  const textToHtmlRatio = bodyText.length / htmlLength;
  const isSpaShell = wordCount < 60 && ($("#root, #app, #__next").length > 0 || scriptCount >= 5);

  const internalLinks = extractInternalLinks($, finalOrigin);
  const sameAsCandidates = extractSocialLinks($, finalOrigin);
  const homeDigest = extractHomepageDigest($, finalUrl.toString(), title, metaDesc);
  const hasFaqSignals =
    /faq|frequently asked/i.test(bodyText) ||
    $("h2, h3").toArray().some((el) => $(el).text().trim().endsWith("?"));

  const hasAboutOrContact = internalLinks.some((l) => /\/(about|company|team|contact|support)/.test(l.pathname)) || $('a[href^="mailto:"]').length > 0;
  const hasPricingOrOffer = internalLinks.some((l) => /\/(pricing|plans|features|product|services)/.test(l.pathname));
  const hasLegalTrust = internalLinks.some((l) => /\/(privacy|terms|legal|imprint)/.test(l.pathname));

  const botStatus = (name) => botAudit.bots.find((b) => b.name === name)?.status || "default-allowed";
  const isHttps = finalUrl.protocol === "https:";
  const noindexBlocked = metaRobots.includes("noindex") || xRobotsTag.includes("noindex");
  const noaiBlocked = metaRobots.includes("noai") || xRobotsTag.includes("noai") || metaRobots.includes("noimageai");
  const spaNote = isSpaShell
    ? " (in raw HTML; content rendered via client-side JS is invisible to non-JS crawlers)"
    : "";

  // 26 Weighted Checks across 5 Pillars (total = 100 pts)
  const checks = [
    // Pillar 1: AI Crawler Access (25 pts)
    makeCheck(
      "bot-oai-search", "AI Crawler Access", "OAI-SearchBot allowed (ChatGPT Search)", 5,
      botStatus("OAI-SearchBot") === "blocked" ? "fail" : "pass",
      botStatus("OAI-SearchBot") === "blocked" ? "robots.txt blocks OAI-SearchBot, preventing live ChatGPT search citations." : "OAI-SearchBot can crawl your site for ChatGPT search answers.",
      "Add User-agent: OAI-SearchBot / Allow: / in robots.txt."
    ),
    makeCheck(
      "bot-perplexity", "AI Crawler Access", "PerplexityBot allowed", 5,
      botStatus("PerplexityBot") === "blocked" ? "fail" : "pass",
      botStatus("PerplexityBot") === "blocked" ? "robots.txt blocks PerplexityBot from indexing your pages." : "PerplexityBot is allowed to index and cite your site.",
      "Add User-agent: PerplexityBot / Allow: / in robots.txt."
    ),
    makeCheck(
      "bot-claude", "AI Crawler Access", "ClaudeBot & Claude-SearchBot allowed", 5,
      botStatus("Claude-SearchBot") === "blocked" || botStatus("ClaudeBot") === "blocked" ? "fail" : "pass",
      botStatus("Claude-SearchBot") === "blocked" ? "Claude-SearchBot is blocked in robots.txt." : "Anthropic crawlers are permitted.",
      "Allow Claude-SearchBot in robots.txt so Claude search can cite your brand."
    ),
    makeCheck(
      "bot-gptbot", "AI Crawler Access", "GPTBot / ChatGPT-User policy clarity", 4,
      botStatus("ChatGPT-User") === "blocked" ? "fail" : botStatus("GPTBot") === "blocked" ? "warn" : "pass",
      botStatus("ChatGPT-User") === "blocked" ? "ChatGPT-User is blocked, stopping live user-triggered link retrieval." : botStatus("GPTBot") === "blocked" ? "GPTBot training crawler is blocked (acceptable if intentional, ensure OAI-SearchBot stays open)." : "OpenAI retrieval and indexing bots are allowed.",
      "Keep OAI-SearchBot and ChatGPT-User explicitly allowed in robots.txt."
    ),
    makeCheck(
      "bot-robots-present", "AI Crawler Access", "robots.txt file exists and is valid", 3,
      hasRobots ? "pass" : robotsReturnedHtml ? "fail" : "warn",
      hasRobots
        ? "robots.txt responded with HTTP 200."
        : robotsReturnedHtml
          ? "Your SPA fallback is serving index.html (HTML) at /robots.txt instead of text/plain."
          : "No robots.txt found; bots rely on defaults without explicit AI rules or Sitemap pointer.",
      robotsReturnedHtml
        ? "Configure your host or public/ folder to serve a real plain-text /robots.txt file."
        : "Publish a clean /robots.txt with explicit AI citation rules and a Sitemap directive."
    ),
    makeCheck(
      "bot-meta-noai", "AI Crawler Access", "No blocking noindex / noai directives", 3,
      noindexBlocked ? "fail" : noaiBlocked ? "warn" : "pass",
      noindexBlocked ? "Page sets noindex in meta robots or X-Robots-Tag." : noaiBlocked ? "Page carries a noai directive." : "No meta robots or HTTP X-Robots-Tag blocks detected.",
      "Remove accidental noindex or noai headers on public marketing pages."
    ),

    // Pillar 2: AI Discovery Files (20 pts)
    makeCheck(
      "disc-llms-exists", "AI Discovery Files", "/llms.txt file published", 7,
      hasLlmsTxt ? "pass" : "fail",
      hasLlmsTxt ? "/llms.txt is published and readable." : "Missing /llms.txt — AI agents have no curated Markdown map of your business and pricing.",
      "Publish a spec-compliant /llms.txt at your domain root."
    ),
    makeCheck(
      "disc-llms-spec", "AI Discovery Files", "/llms.txt follows H1 + summary spec", 3,
      !hasLlmsTxt ? "fail" : llmsValidHeading ? "pass" : "warn",
      !hasLlmsTxt ? "No /llms.txt file to validate." : llmsValidHeading ? "/llms.txt uses valid H1 header structure." : "/llms.txt exists but is missing a top-level # H1 heading.",
      "Format /llms.txt with # Brand Name, > Summary blockquote, and ## Section links."
    ),
    makeCheck(
      "disc-llms-full", "AI Discovery Files", "/llms-full.txt companion digest", 3,
      hasLlmsFull ? "pass" : "fail",
      hasLlmsFull ? "/llms-full.txt companion Markdown digest detected." : "No /llms-full.txt companion file found for deep AI context ingestion.",
      "Include /llms-full.txt summarizing your core pages in clean Markdown."
    ),
    makeCheck(
      "disc-sitemap", "AI Discovery Files", "Valid XML sitemap published", 4,
      hasSitemap ? "pass" : "fail",
      hasSitemap ? `XML sitemap detected (${sitemapUrls.length} same-origin URLs sampled).` : "No valid /sitemap.xml detected.",
      "Expose an up-to-date /sitemap.xml and reference it inside robots.txt."
    ),
    makeCheck(
      "disc-sitemap-robots", "AI Discovery Files", "Sitemap referenced in robots.txt", 3,
      botAudit.sitemaps.length > 0 ? "pass" : hasSitemap ? "warn" : "fail",
      botAudit.sitemaps.length > 0 ? `robots.txt declares ${botAudit.sitemaps.length} Sitemap directive(s).` : "robots.txt does not declare a Sitemap: URL.",
      "Add Sitemap: https://yourdomain.com/sitemap.xml to robots.txt."
    ),

    // Pillar 3: Structured Data & Entity Clarity (20 pts)
    makeCheck(
      "schema-jsonld-present", "Structured Data & Entity Clarity", "JSON-LD structured data present", 6,
      jsonLd.count > 0 ? "pass" : "fail",
      jsonLd.count > 0 ? `Found ${jsonLd.count} valid JSON-LD entity block(s): ${jsonLd.types.join(", ") || "Untyped"}.` : "No JSON-LD structured data found on homepage.",
      "Add Organization and WebSite JSON-LD markup in your <head>."
    ),
    makeCheck(
      "schema-jsonld-valid", "Structured Data & Entity Clarity", "All JSON-LD blocks parse cleanly", 3,
      jsonLd.invalidCount > 0 ? "fail" : jsonLd.count > 0 ? "pass" : "fail",
      jsonLd.invalidCount > 0 ? `${jsonLd.invalidCount} JSON-LD script block(s) contain syntax errors.` : jsonLd.count > 0 ? "All JSON-LD blocks are valid JSON." : "No JSON-LD blocks found on the homepage.",
      jsonLd.invalidCount > 0 ? "Fix malformed JSON inside <script type=\"application/ld+json\">." : "Add valid JSON-LD markup from schema-markup.html in your <head>."
    ),
    makeCheck(
      "schema-org-website", "Structured Data & Entity Clarity", "Organization / Product / Software entity defined", 5,
      jsonLd.types.some((t) => /Organization|LocalBusiness|SoftwareApplication|Product|WebSite/i.test(t)) ? "pass" : jsonLd.count > 0 ? "warn" : "fail",
      jsonLd.types.length > 0 ? `Detected schema types: ${jsonLd.types.join(", ")}.` : "No Organization, Product, or SoftwareApplication schema defined.",
      "Declare clear Organization and SoftwareApplication/Product schema with pricing and description."
    ),
    makeCheck(
      "schema-sameas", "Structured Data & Entity Clarity", "sameAs authority links in schema", 3,
      jsonLd.hasSameAs ? "pass" : jsonLd.count === 0 ? "fail" : "warn",
      jsonLd.hasSameAs
        ? "Schema includes sameAs links tying your brand to external profiles."
        : jsonLd.count === 0
          ? "No JSON-LD Organization block present for sameAs links."
          : "Schema lacks sameAs links (GitHub, LinkedIn, X, Crunchbase) for entity disambiguation.",
      "Add a sameAs array to your Organization JSON-LD."
    ),
    makeCheck(
      "schema-opengraph", "Structured Data & Entity Clarity", "OpenGraph title & description tags", 3,
      ogTitle && ogDesc ? "pass" : ogTitle || ogDesc ? "warn" : "fail",
      ogTitle && ogDesc ? "OpenGraph og:title and og:description are configured." : "Missing og:title or og:description metadata.",
      "Set clean og:title and og:description tags."
    ),

    // Pillar 4: Content Extractability & SSR (20 pts)
    makeCheck(
      "ssr-no-empty-shell", "Content Extractability & SSR", "Server-rendered text (not an empty JS shell)", 6,
      isSpaShell ? "fail" : wordCount >= 120 ? "pass" : "warn",
      isSpaShell ? `Only ${wordCount} visible words in raw HTML with heavy JS bundle — many AI crawlers see a blank page.` : `Server returned ${wordCount} visible words in initial HTML.`,
      "Enable SSR/SSG or pre-render key marketing pages so raw HTML contains full copy."
    ),
    makeCheck(
      "ssr-word-count", "Content Extractability & SSR", "Substantial machine-readable copy (>= 150 words)", 4,
      wordCount >= 150 ? "pass" : wordCount >= 60 ? "warn" : "fail",
      `Homepage exposes ${wordCount} visible words in raw HTML.`,
      "Provide clear, scannable product explanations and use-case copy in raw HTML."
    ),
    makeCheck(
      "ssr-headings", "Content Extractability & SSR", "Clean H1 + H2 heading hierarchy", 3,
      h1Count === 1 && h2Count >= 2 ? "pass" : h1Count >= 1 ? "warn" : "fail",
      `Detected ${h1Count} H1, ${h2Count} H2, and ${h3Count} H3 heading(s)${h1Count === 0 ? spaNote : ""}.`,
      "Use exactly one descriptive H1 and structured H2 sections."
    ),
    makeCheck(
      "ssr-landmarks", "Content Extractability & SSR", "Semantic HTML landmarks (<main>/<article>/<nav>)", 2,
      hasSemanticMain && hasSemanticNav ? "pass" : hasSemanticMain || hasSemanticNav ? "warn" : "fail",
      hasSemanticMain ? "Semantic <main>/<article> landmark helps extractors ignore boilerplate." : `Missing semantic <main> or <article> wrapper${spaNote}.`,
      "Wrap core page content in <main> or <article>."
    ),
    makeCheck(
      "ssr-text-ratio", "Content Extractability & SSR", "Healthy text-to-HTML ratio (>= 8%)", 2,
      textToHtmlRatio >= 0.08 ? "pass" : textToHtmlRatio >= 0.03 ? "warn" : "fail",
      `Text-to-HTML ratio is ${(textToHtmlRatio * 100).toFixed(1)}%.`,
      "Reduce inline script/style bloat on marketing pages."
    ),
    makeCheck(
      "ssr-faq", "Content Extractability & SSR", "Q&A / FAQ extractable sections", 3,
      hasFaqSignals ? "pass" : isSpaShell ? "fail" : "warn",
      hasFaqSignals
        ? "Detected question-style headings or FAQ content that LLMs love to quote."
        : `No explicit Q&A / FAQ section detected${spaNote || " on homepage"}.`,
      "Add concise question-and-answer blocks + FAQPage JSON-LD."
    ),

    // Pillar 5: Trust & Citation Signals (15 pts)
    makeCheck(
      "trust-https", "Trust & Citation Signals", "HTTPS enabled & canonical URL set", 4,
      isHttps && canonicalHref ? "pass" : isHttps ? "warn" : "fail",
      isHttps ? (canonicalHref ? "Served over HTTPS with canonical link." : "Served over HTTPS, but missing <link rel=\"canonical\">.") : "Site is not enforcing HTTPS.",
      isSpaShell ? "Enforce HTTPS and inject route-specific canonical URLs dynamically per route." : "Enforce HTTPS and add <link rel=\"canonical\">."
    ),
    makeCheck(
      "trust-title-meta", "Trust & Citation Signals", "Descriptive title & meta description", 4,
      title.length >= 15 && metaDesc.length >= 50 ? "pass" : title ? "warn" : "fail",
      title ? `Title (${title.length} chars) & meta description (${metaDesc.length} chars) found.` : "Missing <title> or meta description.",
      "Write a crisp 40–60 char title and 110–155 char factual description."
    ),
    makeCheck(
      "trust-entity-pages", "Trust & Citation Signals", "Pricing / About / Contact links discoverable", 4,
      hasAboutOrContact && hasPricingOrOffer ? "pass" : hasAboutOrContact || hasPricingOrOffer ? "warn" : "fail",
      `About/Contact link: ${hasAboutOrContact ? "Yes" : "No"}; Pricing/Product link: ${hasPricingOrOffer ? "Yes" : "No"}${!hasAboutOrContact || !hasPricingOrOffer ? spaNote : ""}.`,
      "Link clearly to About, Pricing, and Contact pages in server-rendered HTML."
    ),
    makeCheck(
      "trust-legal-speed", "Trust & Citation Signals", "Privacy/Terms trust links & fast TTFB (< 2s)", 3,
      hasLegalTrust && homeRes.latencyMs < 2000 ? "pass" : hasLegalTrust || homeRes.latencyMs < 2000 ? "warn" : "fail",
      `Response time: ${homeRes.latencyMs}ms; Privacy/Terms links: ${hasLegalTrust ? "Present" : `Not found${spaNote}`}.`,
      "Publish Privacy Policy & Terms links and keep HTML response times under 1.5s."
    )
  ];

  // Aggregate pillar scores
  const pillarOrder = [
    "AI Crawler Access",
    "AI Discovery Files",
    "Structured Data & Entity Clarity",
    "Content Extractability & SSR",
    "Trust & Citation Signals"
  ];
  const pillars = pillarOrder.map((name) => {
    const items = checks.filter((c) => c.pillar === name);
    const max = items.reduce((s, c) => s + c.weight, 0);
    const score = items.reduce((s, c) => s + c.earned, 0);
    return {
      name,
      score,
      max,
      percent: Math.round((score / max) * 100)
    };
  });

  const totalScore = Math.max(0, Math.min(100, checks.reduce((s, c) => s + c.earned, 0)));
  const grade = gradeFromScore(totalScore);

  const brandName = (title.split(/[|\-–—·:]/)[0] || domain).trim() || domain;
  const summary = metaDesc || `Official website for ${brandName} (${finalOrigin}).`;

  const criticalIssues = checks
    .filter((c) => c.status !== "pass")
    .sort((a, b) => (b.weight - b.earned) - (a.weight - a.earned))
    .slice(0, 3);

  const llmsPreview = buildStarterLlmsTxt({ brandName, origin: finalOrigin, summary, links: internalLinks });
  const schemaPreview = buildStarterJsonLd({ brandName, origin: finalOrigin, summary, title });

  const scanId = crypto.randomUUID();

  return {
    scanId,
    scannedAt: new Date().toISOString(),
    url: finalUrl.toString(),
    origin: finalOrigin,
    domain,
    brandName,
    title,
    metaDesc: summary,
    httpStatus: homeRes.status,
    latencyMs: homeRes.latencyMs,
    score: totalScore,
    grade,
    pillars,
    checks,
    criticalIssues,
    botAudit,
    discovery: {
      hasRobots,
      robotsReturnedHtml,
      hasLlmsTxt,
      hasLlmsFull,
      hasSitemap,
      sitemapUrlsCount: sitemapUrls.length
    },
    stats: {
      wordCount,
      h1Count,
      h2Count,
      jsonLdCount: jsonLd.count,
      jsonLdTypes: jsonLd.types,
      isSpaShell,
      titleTooShort: title.length < 25,
      descTooShort: metaDesc.length < 110
    },
    internalLinks,
    sameAsCandidates,
    homeDigest,
    sitemapUrls,
    previews: {
      llmsTxt: llmsPreview,
      jsonLd: schemaPreview
    }
  };
}
