import { describe, expect, test } from 'bun:test';
import worker from '../src/index.ts';
import {
  MAX_PAGES_PER_SHOP,
  MIN_DELAY_MS,
  USER_AGENT,
  refreshAllowlistedOffers,
  taipeiDate,
  type CrawlerDB,
  type OfferMatchSpec,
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
      {
        fetchImpl,
        sleep: async () => {},
        now: new Date('2026-12-16T02:00:00Z'),
        offerSpecs: {
          'o-box': { kind: 'variation_label', label: '單盒' },
          'o-case': { kind: 'variation_label', label: '一箱12盒' },
        },
      },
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
      variations: [],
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
      {
        fetchImpl,
        sleep: async (ms) => { sleeps.push(ms); },
        now: new Date('2026-12-16T02:00:00Z'),
        offerSpecs: {
          'o-404': { kind: 'no_variation' },
          'o-bad-html': { kind: 'no_variation' },
          'o-unknown': { kind: 'no_variation' },
        },
      },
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

    const summary = await refreshAllowlistedOffers(
      { DB: db },
      {
        fetchImpl,
        sleep: async () => {},
        offerSpecs: {
          'o-1': { kind: 'no_variation' },
          'o-2': { kind: 'no_variation' },
        },
      },
    );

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
      makeOffer({ id: 'o-redir', outbound_link: 'https://www.vigorkobo.com/products/a-redir' }),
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
      variations: [],
      unlimited_quantity: false,
      out_of_stock_orderable: false,
    });
    const offerSpecs: Record<string, OfferMatchSpec> = Object.fromEntries(
      rows.map((r) => [r.id, { kind: 'no_variation' as const }]),
    );

    const fetchImpl: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nDisallow:\n', { status: 200 });
      if (url.endsWith('/a-redir')) {
        return new Response(null, { status: 302, headers: { location: 'https://other.example.com/pwn' } });
      }
      return new Response(okHtml, { status: 200 });
    }) as typeof fetch;

    // Pick a date whose (taipeiDayIndex * 5) % 7 === 0 so a-redir is index 0
    const summary = await refreshAllowlistedOffers(
      { DB: db },
      { fetchImpl, sleep: async () => {}, now: new Date('1970-01-01T00:00:00Z'), offerSpecs },
    );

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

  test('does not cross-apply a single remaining named variation to a missing sibling offer', async () => {
    const rows: OfferRow[] = [
      makeOffer({ id: 'o-box', variant_id: 'v-box', variant_name: '單盒' }),
      makeOffer({ id: 'o-case', variant_id: 'v-case', variant_name: '一箱♥12盒' }),
    ];
    const { db, writes } = createFakeDb(rows);
    // Page now only has 單盒; 一箱♥12盒 disappeared from the page.
    const html = makeProductHtml({
      _id: 'prod-1',
      title_translations: { 'zh-hant': '鳳梨茶酥禮盒' },
      unlimited_quantity: false,
      out_of_stock_orderable: false,
      variations: [
        { key: 'shopline-1', fields_translations: { 'zh-hant': ['單盒'] }, price: { cents: 880 }, quantity: 5 },
      ],
    });
    const fetchImpl: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nDisallow:\n', { status: 200 });
      return new Response(html, { status: 200 });
    }) as typeof fetch;

    const summary = await refreshAllowlistedOffers(
      { DB: db },
      {
        fetchImpl,
        sleep: async () => {},
        now: new Date('2026-12-16T02:00:00Z'),
        offerSpecs: {
          'o-box': { kind: 'variation_label', label: '單盒' },
          'o-case': { kind: 'variation_label', label: '一箱♥12盒' },
        },
      },
    );

    expect(summary.updated).toBe(1);
    expect(summary.skipped).toBe(1);
    expect(writes).toEqual([
      {
        sql: 'UPDATE offers SET amount = ?, checked_on = ?, hidden = 0 WHERE id = ?',
        values: [880, '2026-12-16', 'o-box'],
      },
    ]);
  });

  test('stops shop on oversized Crawl-delay, HTML/challenge robots.txt, robots disallow, or redirect to disallowed path', async () => {
    // 1. Crawl-delay > 60s stops shop without shortening delay
    const rows1: OfferRow[] = [makeOffer({ id: 'o-1' })];
    const spec1: Record<string, OfferMatchSpec> = { 'o-1': { kind: 'no_variation' } };
    const { db: db1 } = createFakeDb(rows1);
    const s1 = await refreshAllowlistedOffers(
      { DB: db1 },
      {
        fetchImpl: (async () => new Response('User-agent: *\nCrawl-delay: 120\n', { status: 200 })) as typeof fetch,
        sleep: async () => {},
        offerSpecs: spec1,
      },
    );
    expect(s1.stoppedShops).toEqual(['www.vigorkobo.com']);
    expect(s1.pagesFetched).toBe(0);
    expect(s1.skipped).toBe(1);

    // 2. 200 HTML challenge returned for robots.txt stops shop
    const { db: db2 } = createFakeDb(rows1);
    const s2 = await refreshAllowlistedOffers(
      { DB: db2 },
      {
        fetchImpl: (async () =>
          new Response('<!doctype html><html><head><title>Just a moment...</title></head></html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          })) as typeof fetch,
        sleep: async () => {},
        offerSpecs: spec1,
      },
    );
    expect(s2.stoppedShops).toEqual(['www.vigorkobo.com']);
    expect(s2.pagesFetched).toBe(0);

    // 3. Disallowed URL stops the entire shop (does not continue to later URLs)
    const rows3: OfferRow[] = [
      makeOffer({ id: 'o-dis', outbound_link: 'https://www.vigorkobo.com/products/a-blocked' }),
      makeOffer({ id: 'o-ok', outbound_link: 'https://www.vigorkobo.com/products/b-allowed' }),
    ];
    const { db: db3 } = createFakeDb(rows3);
    const s3 = await refreshAllowlistedOffers(
      { DB: db3 },
      {
        fetchImpl: (async () => new Response('User-agent: *\nDisallow: /products/a-blocked\n', { status: 200 })) as typeof fetch,
        sleep: async () => {},
        now: new Date('1970-01-01T00:00:00Z'),
        offerSpecs: { 'o-dis': { kind: 'no_variation' }, 'o-ok': { kind: 'no_variation' } },
      },
    );
    expect(s3.stoppedShops).toEqual(['www.vigorkobo.com']);
    expect(s3.pagesFetched).toBe(0);
    expect(s3.skipped).toBe(2);

    // 4. Redirect to a robots-disallowed path stops the entire shop immediately
    const rows4: OfferRow[] = [
      makeOffer({ id: 'o-redir-block', outbound_link: 'https://www.vigorkobo.com/products/a-start' }),
      makeOffer({ id: 'o-after', outbound_link: 'https://www.vigorkobo.com/products/b-next' }),
    ];
    const { db: db4 } = createFakeDb(rows4);
    const fetched4: string[] = [];
    const s4 = await refreshAllowlistedOffers(
      { DB: db4 },
      {
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input.toString();
          fetched4.push(url);
          if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nDisallow: /private/\n', { status: 200 });
          if (url.endsWith('/a-start')) {
            return new Response(null, { status: 302, headers: { location: '/private/hidden' } });
          }
          return new Response('should not fetch b-next', { status: 200 });
        }) as typeof fetch,
        sleep: async () => {},
        now: new Date('1970-01-01T00:00:00Z'),
        offerSpecs: { 'o-redir-block': { kind: 'no_variation' }, 'o-after': { kind: 'no_variation' } },
      },
    );
    expect(s4.stoppedShops).toEqual(['www.vigorkobo.com']);
    expect(s4.pagesFetched).toBe(1);
    expect(s4.skipped).toBe(2);
    expect(fetched4).toEqual([
      'https://www.vigorkobo.com/robots.txt',
      'https://www.vigorkobo.com/products/a-start',
    ]);
  });

  test('fails closed on unlabeled real variation, missing/malformed variations, and single-offer variation mismatch; updates genuine single-product', async () => {
    // 1. Real variation with absent fields_translations (label: '', id !== product.id) must not match no_variation spec
    const rows1: OfferRow[] = [makeOffer({ id: 'o-single', variant_id: 'v-curated', variant_name: '10入' })];
    const { db: db1, writes: w1 } = createFakeDb(rows1);
    const unlabeledVarHtml = makeProductHtml({
      _id: 'prod-real',
      title_translations: { 'zh-hant': 'Cake' },
      unlimited_quantity: false,
      out_of_stock_orderable: false,
      variations: [{ key: 'var-key-999', fields_translations: {}, price: { cents: 688 }, quantity: 5 }],
    });
    const s1 = await refreshAllowlistedOffers(
      { DB: db1 },
      {
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url.endsWith('/robots.txt')) return new Response('', { status: 404 });
          return new Response(unlabeledVarHtml, { status: 200 });
        }) as typeof fetch,
        sleep: async () => {},
        offerSpecs: { 'o-single': { kind: 'no_variation' } },
      },
    );
    expect(s1.updated).toBe(0);
    expect(s1.skipped).toBe(1);
    expect(w1).toEqual([]);

    // 2. Single curated offer with missing/malformed variations field in HTML must fail closed
    const { db: db2, writes: w2 } = createFakeDb(rows1);
    const missingVarsHtml = makeProductHtml({
      _id: 'prod-missing-vars',
      title_translations: { 'zh-hant': '鳳梨茶酥禮盒' },
      price: { cents: 880 },
      quantity: 5,
      unlimited_quantity: false,
      out_of_stock_orderable: false,
    });
    const s2 = await refreshAllowlistedOffers(
      { DB: db2 },
      {
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url.endsWith('/robots.txt')) return new Response('', { status: 404 });
          return new Response(missingVarsHtml, { status: 200 });
        }) as typeof fetch,
        sleep: async () => {},
        offerSpecs: { 'o-single': { kind: 'no_variation' } },
      },
    );
    expect(s2.updated).toBe(0);
    expect(s2.skipped).toBe(1);
    expect(w2).toEqual([]);

    // 3. Single curated variation_label offer must NOT match synthetic variations:[] product price
    const { db: db3, writes: w3 } = createFakeDb(rows1);
    const emptyVarsHtml = makeProductHtml({
      _id: 'prod-empty-vars',
      title_translations: { 'zh-hant': '鳳梨茶酥禮盒' },
      price: { cents: 688 },
      quantity: 5,
      variations: [],
      unlimited_quantity: false,
      out_of_stock_orderable: false,
    });
    const s3 = await refreshAllowlistedOffers(
      { DB: db3 },
      {
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url.endsWith('/robots.txt')) return new Response('', { status: 404 });
          return new Response(emptyVarsHtml, { status: 200 });
        }) as typeof fetch,
        sleep: async () => {},
        offerSpecs: { 'o-single': { kind: 'variation_label', label: '單盒' } },
      },
    );
    expect(s3.updated).toBe(0);
    expect(s3.skipped).toBe(1);
    expect(w3).toEqual([]);

    // 4. Genuine single-product page (explicit variations:[]) with explicit no_variation spec updates cleanly
    const { db: db4, writes: w4 } = createFakeDb(rows1);
    const s4 = await refreshAllowlistedOffers(
      { DB: db4 },
      {
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url.endsWith('/robots.txt')) return new Response('', { status: 404 });
          return new Response(emptyVarsHtml, { status: 200 });
        }) as typeof fetch,
        sleep: async () => {},
        now: new Date('2026-12-16T02:00:00Z'),
        offerSpecs: { 'o-single': { kind: 'no_variation' } },
      },
    );
    expect(s4.updated).toBe(1);
    expect(s4.skipped).toBe(0);
    expect(w4).toEqual([
      {
        sql: 'UPDATE offers SET amount = ?, checked_on = ?, hidden = 0 WHERE id = ?',
        values: [688, '2026-12-16', 'o-single'],
      },
    ]);
  });

  test('counts thrown fetches against quota/pacing and rotates across days even when earlier URLs keep failing', async () => {
    const rows: OfferRow[] = Array.from({ length: 7 }, (_, i) =>
      makeOffer({ id: `o-${i}`, outbound_link: `https://www.vigorkobo.com/products/p${i}`, checked_on: null }),
    );
    const { db } = createFakeDb(rows);
    const day0Fetched: string[] = [];
    const day0Sleeps: number[] = [];

    const failingFetch = (bucket: string[]): typeof fetch =>
      (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nDisallow:\n', { status: 200 });
        bucket.push(url);
        throw new Error('network error');
      }) as typeof fetch;

    const offerSpecs: Record<string, OfferMatchSpec> = Object.fromEntries(
      rows.map((r) => [r.id, { kind: 'no_variation' as const }]),
    );

    const s0 = await refreshAllowlistedOffers(
      { DB: db },
      {
        fetchImpl: failingFetch(day0Fetched),
        sleep: async (ms) => { day0Sleeps.push(ms); },
        now: new Date('1970-01-01T00:00:00Z'),
        offerSpecs,
      },
    );
    expect(s0.pagesFetched).toBe(MAX_PAGES_PER_SHOP);
    expect(s0.skipped).toBe(7);
    expect(day0Sleeps).toEqual([MIN_DELAY_MS, MIN_DELAY_MS, MIN_DELAY_MS, MIN_DELAY_MS]);
    expect(day0Fetched).toEqual([
      'https://www.vigorkobo.com/products/p0',
      'https://www.vigorkobo.com/products/p1',
      'https://www.vigorkobo.com/products/p2',
      'https://www.vigorkobo.com/products/p3',
      'https://www.vigorkobo.com/products/p4',
    ]);

    // Next day rotates to p5, p6, p0, p1, p2 even though checked_on never advanced on Day 0
    const day1Fetched: string[] = [];
    const s1 = await refreshAllowlistedOffers(
      { DB: db },
      {
        fetchImpl: failingFetch(day1Fetched),
        sleep: async () => {},
        now: new Date('1970-01-02T00:00:00Z'),
        offerSpecs,
      },
    );
    expect(s1.pagesFetched).toBe(MAX_PAGES_PER_SHOP);
    expect(day1Fetched).toEqual([
      'https://www.vigorkobo.com/products/p5',
      'https://www.vigorkobo.com/products/p6',
      'https://www.vigorkobo.com/products/p0',
      'https://www.vigorkobo.com/products/p1',
      'https://www.vigorkobo.com/products/p2',
    ]);
  });

  test('skips unregistered offers before grouping/fetching so they never consume quota or get hidden on 404', async () => {
    const rows: OfferRow[] = [
      ...Array.from({ length: MAX_PAGES_PER_SHOP }, (_, i) =>
        makeOffer({ id: `unreg-${i}`, outbound_link: `https://www.vigorkobo.com/products/a-unreg-${i}` }),
      ),
      makeOffer({ id: 'reg-ok', outbound_link: 'https://www.vigorkobo.com/products/z-allowlisted' }),
    ];
    const { db, writes } = createFakeDb(rows);
    const fetched: string[] = [];
    const okHtml = makeProductHtml({
      _id: 'prod-ok',
      title_translations: { 'zh-hant': 'Allowlisted' },
      price: { cents: 688 },
      quantity: 4,
      variations: [],
      unlimited_quantity: false,
      out_of_stock_orderable: false,
    });

    const fetchImpl: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      fetched.push(url);
      if (url.endsWith('/robots.txt')) return new Response('', { status: 404 });
      if (url.includes('a-unreg-')) return new Response('Not Found', { status: 404 });
      return new Response(okHtml, { status: 200 });
    }) as typeof fetch;

    const summary = await refreshAllowlistedOffers(
      { DB: db },
      {
        fetchImpl,
        sleep: async () => {},
        now: new Date('2026-12-16T02:00:00Z'),
        offerSpecs: { 'reg-ok': { kind: 'no_variation' } },
      },
    );

    expect(summary).toEqual({
      shopsChecked: 1,
      pagesFetched: 1,
      updated: 1,
      hidden: 0,
      skipped: MAX_PAGES_PER_SHOP,
      stoppedShops: [],
    });
    expect(fetched).toEqual([
      'https://www.vigorkobo.com/robots.txt',
      'https://www.vigorkobo.com/products/z-allowlisted',
    ]);
    expect(writes).toEqual([
      {
        sql: 'UPDATE offers SET amount = ?, checked_on = ?, hidden = 0 WHERE id = ?',
        values: [688, '2026-12-16', 'reg-ok'],
      },
    ]);
  });
});
