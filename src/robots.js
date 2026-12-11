export const AI_BOTS = [
  { name: "GPTBot", vendor: "OpenAI", role: "AI Training & Indexing", criticalForSearch: false },
  { name: "OAI-SearchBot", vendor: "OpenAI", role: "AI Search / Citation", criticalForSearch: true },
  { name: "ChatGPT-User", vendor: "OpenAI", role: "Live ChatGPT Retrieval", criticalForSearch: true },
  { name: "ClaudeBot", vendor: "Anthropic", role: "AI Training & Indexing", criticalForSearch: false },
  { name: "Claude-SearchBot", vendor: "Anthropic", role: "AI Search / Citation", criticalForSearch: true },
  { name: "PerplexityBot", vendor: "Perplexity", role: "AI Search / Citation", criticalForSearch: true },
  { name: "Google-Extended", vendor: "Google", role: "Gemini / AI Overviews Training", criticalForSearch: false },
  { name: "Applebot-Extended", vendor: "Apple", role: "Apple Intelligence", criticalForSearch: false },
  { name: "Meta-ExternalAgent", vendor: "Meta", role: "Meta AI Training & Retrieval", criticalForSearch: false },
  { name: "Amazonbot", vendor: "Amazon", role: "Alexa / Amazon AI", criticalForSearch: false },
  { name: "DuckAssistBot", vendor: "DuckDuckGo", role: "AI Instant Answers", criticalForSearch: true },
  { name: "cohere-ai", vendor: "Cohere", role: "AI Training & Retrieval", criticalForSearch: false },
  { name: "Bytespider", vendor: "ByteDance", role: "AI Training Crawler", criticalForSearch: false },
  { name: "CCBot", vendor: "Common Crawl", role: "Open Training Dataset", criticalForSearch: false }
];

/**
 * Parses robots.txt text into structured User-Agent groups and Sitemap URLs.
 */
export function parseRobotsTxt(rawText) {
  if (!rawText || typeof rawText !== "string") {
    return { groups: [], sitemaps: [] };
  }

  const lines = rawText.split(/\r?\n/);
  const groups = [];
  const sitemaps = [];
  let currentAgents = [];
  let currentRules = [];
  let sawRuleInGroup = false;

  const flushGroup = () => {
    if (currentAgents.length > 0) {
      groups.push({ agents: currentAgents, rules: currentRules });
    }
    currentAgents = [];
    currentRules = [];
    sawRuleInGroup = false;
  };

  for (const rawLine of lines) {
    const clean = rawLine.replace(/#.*$/, "").trim();
    if (!clean) continue;
    const colon = clean.indexOf(":");
    if (colon === -1) continue;

    const field = clean.slice(0, colon).trim().toLowerCase();
    const value = clean.slice(colon + 1).trim();

    if (field === "sitemap") {
      if (value) sitemaps.push(value);
      continue;
    }

    if (field === "user-agent") {
      if (sawRuleInGroup) {
        flushGroup();
      }
      if (value) currentAgents.push(value.toLowerCase());
      continue;
    }

    if (field === "allow" || field === "disallow") {
      sawRuleInGroup = true;
      currentRules.push({ type: field, path: value });
    }
  }
  flushGroup();

  return { groups, sitemaps };
}

function matchPath(targetPath, pattern) {
  if (pattern === "") return false;
  let regexStr = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      regexStr += ".*";
    } else if (ch === "$" && i === pattern.length - 1) {
      regexStr += "$";
    } else {
      regexStr += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(regexStr).test(targetPath);
}

/**
 * Evaluates root ("/") access for a specific bot using RFC 9309 precedence:
 * specific user-agent group overrides "*", and longest matching rule wins
 * (Allow beats Disallow on equal length).
 */
export function evaluateBotAccess(parsedRobots, botName, targetPath = "/") {
  if (!parsedRobots || !parsedRobots.groups || parsedRobots.groups.length === 0) {
    return { status: "default-allowed", matchedRule: null, matchedGroup: null };
  }

  const botLower = botName.toLowerCase();
  const specificGroups = parsedRobots.groups.filter((g) => g.agents.includes(botLower));
  const wildcardGroups = parsedRobots.groups.filter((g) => g.agents.includes("*"));

  const activeGroups = specificGroups.length > 0 ? specificGroups : wildcardGroups;
  const matchedGroup = specificGroups.length > 0 ? botName : wildcardGroups.length > 0 ? "*" : null;

  if (activeGroups.length === 0) {
    return { status: "default-allowed", matchedRule: null, matchedGroup: null };
  }

  let bestRule = null;
  for (const grp of activeGroups) {
    for (const rule of grp.rules) {
      if (rule.type === "disallow" && rule.path === "") {
        continue; // Empty Disallow means allow all
      }
      if (!matchPath(targetPath, rule.path)) continue;

      if (!bestRule || rule.path.length > bestRule.path.length) {
        bestRule = rule;
      } else if (rule.path.length === bestRule.path.length && rule.type === "allow") {
        bestRule = rule;
      }
    }
  }

  if (!bestRule) {
    return { status: matchedGroup === botName ? "allowed" : "default-allowed", matchedRule: null, matchedGroup };
  }

  return {
    status: bestRule.type === "disallow" ? "blocked" : "allowed",
    matchedRule: `${bestRule.type === "allow" ? "Allow" : "Disallow"}: ${bestRule.path}`,
    matchedGroup
  };
}

/**
 * Returns the full 14-bot matrix for a given robots.txt payload.
 */
export function analyzeAiBots(rawRobotsTxt, hasRobotsTxt = true) {
  const parsed = hasRobotsTxt ? parseRobotsTxt(rawRobotsTxt) : { groups: [], sitemaps: [] };
  const bots = AI_BOTS.map((bot) => {
    const evalResult = hasRobotsTxt
      ? evaluateBotAccess(parsed, bot.name, "/")
      : { status: "default-allowed", matchedRule: null, matchedGroup: null };
    return {
      ...bot,
      ...evalResult
    };
  });

  const blockedCount = bots.filter((b) => b.status === "blocked").length;
  const blockedSearchBots = bots.filter((b) => b.criticalForSearch && b.status === "blocked");

  return {
    bots,
    sitemaps: parsed.sitemaps,
    blockedCount,
    blockedSearchBots
  };
}
