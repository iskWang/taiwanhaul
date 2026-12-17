// Minimal robots.txt + Crawl-delay + Content-Signal parser for TaiwanhaulDotComBot (ADR 0004/0005).

export type RobotsPolicy = {
  searchAllowed: boolean;
  crawlDelayMs: number;
  allow: string[];
  disallow: string[];
};

const BOT_TOKEN = 'taiwanhauldotcombot';

function stripComment(line: string): string {
  const hash = line.indexOf('#');
  return (hash >= 0 ? line.slice(0, hash) : line).trim();
}

export function parseRobotsTxt(body: string): RobotsPolicy {
  type Group = { agents: string[]; allow: string[]; disallow: string[]; crawlDelaySec: number; searchDisallowed: boolean };
  const groups: Group[] = [];
  let current: Group | null = null;
  let seenRule = false;
  let globalSearchDisallowed = false;

  for (const rawLine of body.split(/\r?\n/)) {
    const line = stripComment(rawLine);
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (key === 'user-agent') {
      if (!current || seenRule) {
        current = { agents: [], allow: [], disallow: [], crawlDelaySec: 0, searchDisallowed: false };
        groups.push(current);
        seenRule = false;
      }
      current.agents.push(value.toLowerCase());
      continue;
    }

    if (key === 'content-signal') {
      const noSearch = /\bsearch\s*=\s*no\b/i.test(value);
      if (current) {
        seenRule = true;
        if (noSearch) current.searchDisallowed = true;
      } else if (noSearch) {
        globalSearchDisallowed = true;
      }
      continue;
    }

    if (!current) continue;
    seenRule = true;

    if (key === 'disallow') {
      if (value) current.disallow.push(value);
    } else if (key === 'allow') {
      if (value) current.allow.push(value);
    } else if (key === 'crawl-delay') {
      const sec = Number(value);
      if (Number.isFinite(sec) && sec > 0) {
        current.crawlDelaySec = Math.max(current.crawlDelaySec, sec);
      }
    }
  }

  const botGroups = groups.filter((g) => g.agents.some((a) => a === BOT_TOKEN));
  const wildcardGroups = groups.filter((g) => g.agents.includes('*'));
  const active = botGroups.length > 0 ? botGroups : wildcardGroups;

  const allow = active.flatMap((g) => g.allow);
  const disallow = active.flatMap((g) => g.disallow);
  const crawlDelaySec = active.reduce((max, g) => Math.max(max, g.crawlDelaySec), 0);
  const searchAllowed = !globalSearchDisallowed && !active.some((g) => g.searchDisallowed);

  return {
    searchAllowed,
    crawlDelayMs: Math.round(crawlDelaySec * 1000),
    allow,
    disallow,
  };
}

function matchesRule(pathWithQuery: string, pattern: string): boolean {
  if (!pattern) return false;
  const anchoredEnd = pattern.endsWith('$');
  const raw = anchoredEnd ? pattern.slice(0, -1) : pattern;
  const escaped = raw.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
  const regex = new RegExp(`^${escaped}${anchoredEnd ? '$' : ''}`);
  return regex.test(pathWithQuery);
}

export function isPathAllowed(policy: RobotsPolicy, pathWithQuery: string): boolean {
  if (!policy.searchAllowed) return false;
  let bestLen = -1;
  let allowed = true;
  for (const rule of policy.disallow) {
    if (matchesRule(pathWithQuery, rule) && rule.length > bestLen) {
      bestLen = rule.length;
      allowed = false;
    }
  }
  for (const rule of policy.allow) {
    if (matchesRule(pathWithQuery, rule) && rule.length >= bestLen) {
      bestLen = rule.length;
      allowed = true;
    }
  }
  return allowed;
}
