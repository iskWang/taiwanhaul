import { describe, expect, test } from 'bun:test';
import worker from '../src/index.ts';
import {
  MAX_PAGES_PER_SHOP,
  MIN_DELAY_MS,
  USER_AGENT,
  refreshAllowlistedOffers,
  taipeiDate,
  type CrawlerDB,
  type OfferRow,
} from '../src/refresh.ts';
import { isPathAllowed, parseRobotsTxt } from '../src/robots.ts';

function makeProductHtml(product: Record<string, unknown>): string {
  return `<!doctype html><html><head><title>Shop</title></head><body><script>app.value('product', ${JSON.stringify(product)});</script></body></html>`;
}

type DbCall = { sql: string; values: (string | number | null)[] };

function createFakeDb(rows: OfferRow[]): { db: CrawlerDB; writes: DbCall[] } {
  const writes: DbCall[] = [];
  const db: CrawlerDB = {
    prepare(sql: string) {
      return {
        async all<T = OfferRow>() {
          return { results: rows as unknown as T[] };
        },
        bind(...values: (string | number | null)[]) {
          return {
            async run() {
              writes.push({ sql, values });
              return { success: true };
            },
          };
        },
      };
    },
  };
  return { db, writes };
}

function makeOffer(overrides: Partial<OfferRow> = {}): OfferRow {
  return {
    id: 'offer-1',
    variant_id: 'var-1',
    variant_name: '單盒',
    merchant_id: 'vigorkobo',
    outbound_link: 'https://www.vigorkobo.com/products/tea-taste-pineapple-cake-gift-box-1',
    amount: 880,
    checked_on: '2026-12-01',
    hidden: 0,
    ...overrides,
  };
}

describe('robots.ts', () => {
  test('enforces Disallow/Allow specificity and Crawl-delay', () => {
    const policy = parseRobotsTxt(`
User-agent: *
Disallow: /products/private
Allow: /products/private-ok
Crawl-delay: 8
`);
    expect(policy.searchAllowed).toBe(true);
    expect(policy.crawlDelayMs).toBe(8000);
    expect(isPathAllowed(policy, '/products/tea-box')).toBe(true);
    expect(isPathAllowed(policy, '/products/private-item')).toBe(false);
    expect(isPathAllowed(policy, '/products/private-ok')).toBe(true);
  });

  test('prefers TaiwanhaulDotComBot group over wildcard', () => {
    const policy = parseRobotsTxt(`
User-agent: *
Disallow: /

User-agent: TaiwanhaulDotComBot
Allow: /products/
Crawl-delay: 6
`);
    expect(policy.crawlDelayMs).toBe(6000);
    expect(isPathAllowed(policy, '/products/r710')).toBe(true);
  });

  test('blocks shop when Content-Signal sets search=no', () => {
    const policy = parseRobotsTxt(`
User-agent: *
Content-Signal: ai-train=no, search=no
Disallow:
`);
    expect(policy.searchAllowed).toBe(false);
    expect(isPathAllowed(policy, '/products/r710')).toBe(false);
  });
});

describe('refreshAllowlistedOffers', () => {
  test('formats Asia/Taipei date correctly across UTC midnight', () => {
    expect(taipeiDate(new Date('2026-12-16T16:30:00Z'))).toBe('2026-12-17');
    expect(taipeiDate(new Date('2026-12-16T15:59:59Z'))).toBe('2026-12-16');
  });

  test('updates in-stock variants, hides sold-out variants, and deduplicates shared product URLs', async () => {
    const rows: OfferRow[] = [
      makeOffer({ id: 'o-box', variant_id: 'v-box', variant_name: '單盒', hidden: 1 }),
      makeOffer({ id: 'o-case', variant_id: 'v-case', variant_name: '一箱12盒', hidden: 0 }),
    ];
    const { db, writes } = createFakeDb(rows);
    const fetched: string[] = [];
    const seenHeaders: string[] = [];

    const html = makeProductHtml({
      _id: 'prod-1',
      title_translations: { 'zh-hant': '鳳梨茶酥禮盒' },
      unlimited_quantity: false,
      out_of_stock_orderable: false,
      variations: [
        { key: 'shopline-1', fields_translations: { 'zh-hant': ['單盒'] }, price: { cents: 890 }, quantity: 5 },
        { key: 'shopline-2', fields_translations: { 'zh-hant': ['一箱12盒'] }, price: { cents: 10560 }, quantity: 0 },
      ],
    });

    const fetchImpl: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      fetched.push(url);
      seenHeaders.push((init?.headers as Record<string, string> | undefined)?.['User-Agent'] ?? '');
      if (url.endsWith('/robots.txt')) {
        return new Response('User-agent: *\nDisallow: /cart\n', { status: 200 });
      }
      return new Response(html, { status: 200 });
    }) as typeof fetch;

    const summary = await refreshAllowlistedOffers(
      { DB: db },
      { fetchImpl, sleep: async () => {}, now: new Date('2026-12-16T02:00:00Z') },
    );

    expect(summary).toEqual({
      shopsChecked: 1,
      pagesFetched: 1,
      updated: 1,
      hidden: 1,
      skipped: 0,
      stoppedShops: [],
    });
    expect(fetched).toEqual([
      'https://www.vigorkobo.com/robots.txt',
      'https://www.vigorkobo.com/products/tea-taste-pineapple-cake-gift-box-1',
    ]);
    expect(seenHeaders.every((h) => h === USER_AGENT)).toBe(true);
    expect(writes).toEqual([
      {
        sql: 'UPDATE offers SET amount = ?, checked_on = ?, hidden = 0 WHERE id = ?',
        values: [890, '2026-12-16', 'o-box'],
      },
      {
        sql: 'UPDATE offers SET hidden = 1 WHERE id = ?',
        values: ['o-case'],
      },
    ]);
  });

  test('hides offers on 404/410 and leaves offers untouched on parse failure or unknown inventory', async () => {
    const rows: OfferRow[] = [
      makeOffer({ id: 'o-404', outbound_link: 'https://www.vigorkobo.com/products/gone' }),
      makeOffer({ id: 'o-bad-html', outbound_link: 'https://www.vigorkobo.com/products/broken' }),
      makeOffer({ id: 'o-unknown', outbound_link: 'https://www.vigorkobo.com/products/unknown-stock' }),
    ];
    const { db, writes } = createFakeDb(rows);
    const sleeps: number[] = [];

    const unknownHtml = makeProductHtml({
      _id: 'prod-u',
      title_translations: { 'zh-hant': 'Unknown' },
      price: { cents: 688 },
      unlimited_quantity: false,
      out_of_stock_orderable: false,
      // quantity missing -> unknown inventory
    });

    const fetchImpl: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/robots.txt')) return new Response('', { status: 404 });
      if (url.endsWith('/gone')) return new Response('Not Found', { status: 404 });
      if (url.endsWith('/broken')) return new Response('<html><body>No product json</body></html>', { status: 200 });
      return new Response(unknownHtml, { status: 200 });
    }) as typeof fetch;

    const summary = await refreshAllowlistedOffers(
      { DB: db },
      { fetchImpl, sleep: async (ms) => { sleeps.push(ms); }, now: new Date('2026-12-16T02:00:00Z') },
    );

    expect(summary).toEqual({
      shopsChecked: 1,
      pagesFetched: 3,
      updated: 0,
      hidden: 1,
      skipped: 2,
      stoppedShops: [],
    });
    expect(sleeps).toEqual([MIN_DELAY_MS, MIN_DELAY_MS]);
    expect(writes).toEqual([
      { sql: 'UPDATE offers SET hidden = 1 WHERE id = ?', values: ['o-404'] },
    ]);
  });

  test('stops shop immediately on challenge/429 and skips remaining offers', async () => {
    const rows: OfferRow[] = [
      makeOffer({ id: 'o-1', outbound_link: 'https://www.sugar.com.tw/products/r710-gift-set' }),
      makeOffer({ id: 'o-2', outbound_link: 'https://www.sugar.com.tw/products/u705-gift-set' }),
    ];
    const { db, writes } = createFakeDb(rows);

    const fetchImpl: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nDisallow:\n', { status: 200 });
      return new Response('<html><head><title>Just a moment...</title></head></html>', { status: 200 });
    }) as typeof fetch;

    const summary = await refreshAllowlistedOffers({ DB: db }, { fetchImpl, sleep: async () => {} });

    expect(summary).toEqual({
      shopsChecked: 1,
      pagesFetched: 1,
      updated: 0,
      hidden: 0,
      skipped: 2,
      stoppedShops: ['www.sugar.com.tw'],
    });
    expect(writes).toEqual([]);
  });

  test('enforces MAX_PAGES_PER_SHOP, allowlist, HTTPS-only, and blocks cross-host redirects', async () => {
    const rows: OfferRow[] = [
      makeOffer({ id: 'o-non-allow', outbound_link: 'https://evil.example.com/products/1' }),
      makeOffer({ id: 'o-http', outbound_link: 'http://www.vigorkobo.com/products/http-only' }),
      makeOffer({ id: 'o-redir', outbound_link: 'https://www.vigorkobo.com/products/redir' }),
      ...Array.from({ length: MAX_PAGES_PER_SHOP + 1 }, (_, i) =>
        makeOffer({ id: `o-p${i}`, outbound_link: `https://www.vigorkobo.com/products/p${i}` }),
      ),
    ];
    const { db, writes } = createFakeDb(rows);
    const okHtml = makeProductHtml({
      _id: 'p',
      title_translations: { 'zh-hant': 'P' },
      price: { cents: 500 },
      quantity: 3,
      unlimited_quantity: false,
      out_of_stock_orderable: false,
    });

    const fetchImpl: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nDisallow:\n', { status: 200 });
      if (url.endsWith('/redir')) {
        return new Response(null, { status: 302, headers: { location: 'https://other.example.com/pwn' } });
      }
      return new Response(okHtml, { status: 200 });
    }) as typeof fetch;

    const summary = await refreshAllowlistedOffers({ DB: db }, { fetchImpl, sleep: async () => {} });

    expect(summary.pagesFetched).toBe(MAX_PAGES_PER_SHOP);
    expect(summary.updated).toBe(MAX_PAGES_PER_SHOP - 1);
    expect(summary.skipped).toBe(5); // non-allow + http + redir + 2 over cap
    expect(writes.length).toBe(MAX_PAGES_PER_SHOP - 1);
  });

  test('worker entrypoint returns 404 on fetch and schedules refresh on cron', async () => {
    const res = await worker.fetch();
    expect(res.status).toBe(404);

    let scheduledWork: Promise<unknown> | null = null;
    const { db } = createFakeDb([]);
    worker.scheduled({}, { DB: db }, { waitUntil(work) { scheduledWork = work; } });
    expect(scheduledWork !== null).toBe(true);
    await scheduledWork;
  });
});
