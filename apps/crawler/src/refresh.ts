// Daily allowlist Price & availability refresher for curated brand-shop Offers (ADR 0005).
// Reads only existing allowlisted brand-shop Offers via plain fetch; never publishes new Products or Variants.
import { isPathAllowed, parseRobotsTxt } from './robots.ts';
import { parseShoplineProduct, type ShoplineProductResult, type ShoplineVariant } from './shopline.ts';

export const USER_AGENT = 'TaiwanhaulDotComBot/1.0 (+https://taiwanhaul.com/terms)';
export const ELIGIBLE_HOSTS: ReadonlySet<string> = new Set([
  'www.vigorkobo.com',
  'www.sugar.com.tw',
]);
export const MAX_PAGES_PER_SHOP = 5;
export const MIN_DELAY_MS = 5_000;
export const MAX_SUPPORTED_CRAWL_DELAY_MS = 60_000;

export type OfferRow = {
  id: string;
  variant_id: string;
  variant_name: string;
  merchant_id: string;
  outbound_link: string;
  amount: number | null;
  checked_on: string | null;
  hidden: number;
};

export type CrawlerDB = {
  prepare(sql: string): {
    all<T = OfferRow>(): Promise<{ results: T[] }>;
    bind(...values: (string | number | null)[]): { run(): Promise<unknown> };
  };
};

export type CrawlerEnv = {
  DB: CrawlerDB;
};

export type RefreshSummary = {
  shopsChecked: number;
  pagesFetched: number;
  updated: number;
  hidden: number;
  skipped: number;
  stoppedShops: string[];
};

export type RefreshOptions = {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: Date;
  eligibleHosts?: ReadonlySet<string>;
};

export function taipeiDate(now = new Date()): string {
  const shifted = new Date(now.getTime() + 8 * 3600 * 1000);
  return shifted.toISOString().slice(0, 10);
}

export function isChallengePage(status: number, html: string): boolean {
  if (status === 403 || status === 429) return true;
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '';
  return /just a moment|attention required|verify you are human|access denied/i.test(title);
}

function normalizeLabel(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function matchVariant(product: ShoplineProductResult, offer: Pick<OfferRow, 'variant_id' | 'variant_name'>): ShoplineVariant | null {
  if (product.variants.length === 0) return null;
  // Auto-match only for genuine no-variation products (single synthetic variant with empty label).
  if (product.variants.length === 1 && product.variants[0].label === '') {
    return product.variants[0];
  }

  const byId = product.variants.find((v) => v.id === offer.variant_id);
  if (byId) return byId;

  const target = normalizeLabel(offer.variant_name);
  if (!target) return null;
  const byLabel = product.variants.filter((v) => normalizeLabel(v.label) === target);
  return byLabel.length === 1 ? byLabel[0] : null;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const MAX_REDIRECTS = 3;

async function fetchSameHostHttps(
  startUrl: string,
  expectedHost: string,
  fetchImpl: typeof fetch,
  policy?: ReturnType<typeof parseRobotsTxt>,
): Promise<{ res: Response; finalUrl: string } | null> {
  let currentUrl = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetchImpl(currentUrl, {
      headers: { 'User-Agent': USER_AGENT },
      redirect: 'manual',
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location || hop === MAX_REDIRECTS) return null;
      let next: URL;
      try {
        next = new URL(location, currentUrl);
      } catch {
        return null;
      }
      if (next.protocol !== 'https:' || next.hostname !== expectedHost) return null;
      if (policy && !isPathAllowed(policy, next.pathname + next.search)) return null;
      currentUrl = next.href;
      continue;
    }
    return { res, finalUrl: res.url || currentUrl };
  }
  return null;
}

export async function refreshAllowlistedOffers(env: CrawlerEnv, opts: RefreshOptions = {}): Promise<RefreshSummary> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;
  const today = taipeiDate(opts.now ?? new Date());
  const eligibleHosts = opts.eligibleHosts ?? ELIGIBLE_HOSTS;

  const { results: rows } = await env.DB.prepare(
    `SELECT o.id, o.variant_id, v.name AS variant_name, o.merchant_id, o.outbound_link, o.amount, o.checked_on, o.hidden
       FROM offers o
       JOIN merchants m ON m.id = o.merchant_id
       JOIN variants v ON v.id = o.variant_id
      WHERE m.platform_id IS NULL
      ORDER BY o.merchant_id, o.id`,
  ).all<OfferRow>();

  // Group eligible HTTPS offers by host -> URL (deduplicating URLs across variants).
  const byHost = new Map<string, Map<string, OfferRow[]>>();
  let skipped = 0;

  for (const row of rows) {
    let parsed: URL;
    try {
      parsed = new URL(row.outbound_link);
    } catch {
      skipped++;
      continue;
    }
    if (parsed.protocol !== 'https:' || !eligibleHosts.has(parsed.hostname)) {
      skipped++;
      continue;
    }
    let urlMap = byHost.get(parsed.hostname);
    if (!urlMap) {
      urlMap = new Map<string, OfferRow[]>();
      byHost.set(parsed.hostname, urlMap);
    }
    const list = urlMap.get(parsed.href) ?? [];
    list.push(row);
    urlMap.set(parsed.href, list);
  }

  let shopsChecked = 0;
  let pagesFetched = 0;
  let updated = 0;
  let hidden = 0;
  const stoppedShops: string[] = [];

  for (const [host, urlMap] of byHost.entries()) {
    shopsChecked++;

    // 1. Fetch and enforce robots.txt on every run.
    let robotsText = '';
    const shopOfferCount = [...urlMap.values()].reduce((sum, list) => sum + list.length, 0);
    try {
      const fetchedRobots = await fetchSameHostHttps(`https://${host}/robots.txt`, host, fetchImpl);
      if (!fetchedRobots) {
        skipped += shopOfferCount;
        continue;
      }
      const { res: robotsRes } = fetchedRobots;
      if (robotsRes.status === 403 || robotsRes.status === 429) {
        stoppedShops.push(host);
        skipped += shopOfferCount;
        continue;
      }
      if (robotsRes.ok) {
        robotsText = await robotsRes.text();
        const ct = (robotsRes.headers.get('content-type') ?? '').toLowerCase();
        if (isChallengePage(robotsRes.status, robotsText) || ct.includes('text/html') || /^\s*<(?:!doctype\s+html|html\b)/i.test(robotsText)) {
          stoppedShops.push(host);
          skipped += shopOfferCount;
          continue;
        }
      } else if (robotsRes.status !== 404) {
        skipped += shopOfferCount;
        continue;
      }
    } catch {
      skipped += shopOfferCount;
      continue;
    }

    const policy = parseRobotsTxt(robotsText);
    if (!policy.searchAllowed) {
      stoppedShops.push(host);
      skipped += shopOfferCount;
      continue;
    }

    if (policy.crawlDelayMs > MAX_SUPPORTED_CRAWL_DELAY_MS) {
      // Never shorten a shop's requested Crawl-delay; skip the shop if it exceeds Worker budget.
      stoppedShops.push(host);
      skipped += shopOfferCount;
      continue;
    }

    const delayMs = Math.max(MIN_DELAY_MS, policy.crawlDelayMs);
    let fetchedForShop = 0;

    // Sort URLs stalest-first (null/oldest checked_on first) so shops with >5 URLs rotate across runs.
    const entries = [...urlMap.entries()].sort(([urlA, offersA], [urlB, offersB]) => {
      const minA = offersA.reduce((min, o) => ((o.checked_on ?? '') < min ? (o.checked_on ?? '') : min), '9999-99-99');
      const minB = offersB.reduce((min, o) => ((o.checked_on ?? '') < min ? (o.checked_on ?? '') : min), '9999-99-99');
      return minA !== minB ? minA.localeCompare(minB) : urlA.localeCompare(urlB);
    });

    for (let idx = 0; idx < entries.length; idx++) {
      const [url, offers] = entries[idx];
      if (fetchedForShop >= MAX_PAGES_PER_SHOP) {
        skipped += offers.length;
        continue;
      }

      const parsedUrl = new URL(url);
      if (!isPathAllowed(policy, parsedUrl.pathname + parsedUrl.search)) {
        // ADR 0005: stop reading the shop on robots.txt disallow.
        stoppedShops.push(host);
        for (let rem = idx; rem < entries.length; rem++) {
          skipped += entries[rem][1].length;
        }
        break;
      }

      if (fetchedForShop > 0) {
        await sleep(delayMs);
      }

      // Count attempt before network call so failures still consume per-shop quota and trigger pacing.
      fetchedForShop++;
      pagesFetched++;

      let res: Response;
      let finalUrl = url;
      let html = '';
      try {
        const fetched = await fetchSameHostHttps(url, host, fetchImpl, policy);
        if (!fetched) {
          skipped += offers.length;
          continue;
        }
        res = fetched.res;
        finalUrl = fetched.finalUrl;
        html = await res.text();
      } catch {
        skipped += offers.length;
        continue;
      }

      if (isChallengePage(res.status, html)) {
        stoppedShops.push(host);
        for (let rem = idx; rem < entries.length; rem++) {
          skipped += entries[rem][1].length;
        }
        break;
      }

      if (res.status === 404 || res.status === 410) {
        for (const offer of offers) {
          await env.DB.prepare('UPDATE offers SET hidden = 1 WHERE id = ?').bind(offer.id).run();
          hidden++;
        }
        continue;
      }

      if (res.status !== 200) {
        skipped += offers.length;
        continue;
      }

      const product = parseShoplineProduct(html, finalUrl);
      if (!product) {
        // Parse failure: never hide and never refresh checked_on.
        skipped += offers.length;
        continue;
      }

      for (const offer of offers) {
        const variant = matchVariant(product, offer);
        if (!variant) {
          skipped++;
          continue;
        }
        if (variant.inventory === 'sold_out') {
          await env.DB.prepare('UPDATE offers SET hidden = 1 WHERE id = ?').bind(offer.id).run();
          hidden++;
        } else if (variant.inventory === 'in_stock' && variant.amount !== null) {
          await env.DB.prepare('UPDATE offers SET amount = ?, checked_on = ?, hidden = 0 WHERE id = ?')
            .bind(variant.amount, today, offer.id)
            .run();
          updated++;
        } else {
          // Unknown/unparseable inventory or missing price: leave amount, checked_on, and hidden untouched.
          skipped++;
        }
      }
    }
  }

  return { shopsChecked, pagesFetched, updated, hidden, skipped, stoppedShops };
}
