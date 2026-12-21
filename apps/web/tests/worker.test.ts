/// <reference path="../../admin-api/test/bun-sqlite.d.ts" />
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Database } from 'bun:sqlite';
import { scheduled, type BackgroundContext, type FxEnv } from '../worker/fx.ts';
import { route as routeApi, type RouteDeps, type SearchLogEntry } from '../worker/router.ts';
import type { HealthEnv, HealthResponse } from '../worker/health.ts';
import { isAllowedOrigin } from '../worker/origin.ts';
import { verifyTurnstile } from '../worker/turnstile.ts';
import { assertSafeHeaderValue, buildRawEmail, buildMessageId } from '../worker/mime.ts';

import type { Dependencies, Env } from '../worker/handle-contact.ts';
const ORIGIN = 'http://127.0.0.1:8788';

const validBody = {
  name: 'Ana',
  email: 'ana@example.com',
  market: 'ph',
  topic: 'delivery',
  message: 'Where can I buy pineapple cake near Taipei 101?',
  locale: 'en',
  website: '',
  turnstileToken: 'dummy-token',
};

function req(path: string, { method = 'POST', body, headers = {}, origin = ORIGIN, contentType = 'application/json' }: { method?: string; body?: unknown; headers?: HeadersInit; origin?: string | null; contentType?: string | null } = {}): Request {
  const h = new Headers(headers);
  if (origin !== null) h.set('Origin', origin);
  if (contentType !== null) h.set('Content-Type', contentType);
  return new Request(`https://taiwanhaul.example${path}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
}

// Fake env: TURNSTILE_SECRET/CONTACT_TO can be overridden per test; SEND_EMAIL records sends.
function makeEnv(overrides: Partial<Env> = {}) {
  const sent: unknown[] = [];
  return {
    env: {
      CONTACT_FROM: 'contact@taiwanhaul.com',
      CONTACT_TO: 'maintainer@example.com',
      TURNSTILE_SECRET: '1x0000000000000000000000000000000AA',
      SEND_EMAIL: { send: async (msg: unknown) => { sent.push(msg); } },
      ...overrides,
    },
    sent,
  };
}

const passingTurnstileFetch = async () => new Response(JSON.stringify({ success: true }), { status: 200 });
const failingTurnstileFetch = async () => new Response(JSON.stringify({ success: false, 'error-codes': ['invalid-input-response'] }), { status: 200 });

class FakeEmailMessage {
  from: string;
  to: string;
  raw: string;
  constructor(from: string, to: string, raw: string) {
    this.from = from;
    this.to = to;
    this.raw = raw;
  }
}

function deps(fetchImpl: typeof fetch = passingTurnstileFetch) {
  return { fetchImpl, EmailMessageCtor: FakeEmailMessage };
}
async function route(request: Request, env: Env & Partial<HealthEnv>, deps?: RouteDeps): Promise<Response> {
  const response = await routeApi(request, { DB: { prepare: () => assert.fail('unexpected D1 access') }, ...env },
    { log: () => {}, ...deps });
  if (response === null) throw new Error('expected API response');
  return response;
}

test('unknown /api/* route returns 404 JSON', async () => {
  const { env } = makeEnv();
  const res = await route(req('/api/nope', { body: {} }), env, deps());
  assert.equal(res.status, 404);
  assert.equal(res.headers.get('Content-Type'), 'application/json');
});

test('non-POST /api/contact returns 405 with Allow header', async () => {
  const { env } = makeEnv();
  const res = await route(req('/api/contact', { method: 'GET', body: undefined }), env, deps());
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('Allow'), 'POST');
});
test('search forwards same request, preserves upstream response, and adds Server-Timing', async () => {
  const upstream = new Response('{"results":[]}', { status: 206, headers: { 'Content-Type': 'application/json', 'X-Upstream': 'yes' } });
  let forwarded: Request | undefined;
  const response = await route(req('/api/search?q=a%2Fb&locale=en&market=SG', { method: 'GET' }), {}, {
    search: async (request) => { forwarded = request; return upstream; },
  });
  assert.ok(forwarded);
  assert.equal(forwarded.url, 'https://taiwanhaul.example/api/search?q=a%2Fb&locale=en&market=SG');
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('X-Upstream'), 'yes');
  assert.match(response.headers.get('Server-Timing') ?? '', /^search;dur=\d+\.\d, fx;dur=\d+\.\d, total;dur=\d+\.\d$/);
  assert.equal(await response.text(), '{"results":[]}');
});

test('search rejects non-GET and handles missing or failed binding', async () => {
  const post = await route(req('/api/search', { method: 'POST' }), {});
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('Allow'), 'GET');
  const missing = await route(req('/api/search', { method: 'GET' }), {});
  assert.equal(missing.status, 500);
  assert.deepEqual(await missing.json(), { error: 'search_unavailable' });
  const failed = await route(req('/api/search', { method: 'GET' }), {}, { search: async () => { throw new Error('offline'); } });
  assert.equal(failed.status, 500);
  assert.deepEqual(await failed.json(), { error: 'search_unavailable' });
});

test('non-JSON content type is rejected with 415', async () => {
  const { env } = makeEnv();
  const res = await route(req('/api/contact', { body: validBody, contentType: 'text/plain' }), env, deps());
  assert.equal(res.status, 415);
  const data = await res.json();
  assert.equal(data.error, 'server');
});

test('oversized body is rejected with 413', async () => {
  const { env } = makeEnv();
  const big = { ...validBody, message: 'x'.repeat(20 * 1024) };
  const res = await route(req('/api/contact', { body: big }), env, deps());
  assert.equal(res.status, 413);
});

test('malformed JSON is rejected with 400 validation and empty fields', async () => {
  const { env } = makeEnv();
  const res = await route(req('/api/contact', { body: '{not json' }), env, deps());
  assert.equal(res.status, 400);
  const data = await res.json();
  assert.equal(data.error, 'validation');
  assert.deepEqual(data.fields, {});
});

test('missing/disallowed Origin returns 400 server (not captcha)', async () => {
  const { env } = makeEnv();
  const resMissing = await route(req('/api/contact', { body: validBody, origin: null }), env, deps());
  assert.equal(resMissing.status, 400);
  assert.equal((await resMissing.json()).error, 'server');

  const resBad = await route(req('/api/contact', { body: validBody, origin: 'https://evil.example' }), env, deps());
  assert.equal(resBad.status, 400);
  assert.equal((await resBad.json()).error, 'server');
});

test('isAllowedOrigin accepts the documented origins', () => {
  assert.equal(isAllowedOrigin('https://taiwanhaul.com'), true);
  assert.equal(isAllowedOrigin('https://www.taiwanhaul.com'), true);
  assert.equal(isAllowedOrigin('http://taiwanhaul.com'), true);
  assert.equal(isAllowedOrigin('http://evil.taiwanhaul.com'), false);
  assert.equal(isAllowedOrigin('https://taiwanhaul.workers.dev'), true);
  assert.equal(isAllowedOrigin('https://pr-123.taiwanhaul.workers.dev'), true);
  assert.equal(isAllowedOrigin('http://localhost:8788'), true);
  assert.equal(isAllowedOrigin('http://127.0.0.1:8788'), true);
  assert.equal(isAllowedOrigin('https://evil.example'), false);
  assert.equal(isAllowedOrigin(null), false);
  assert.equal(isAllowedOrigin('not-a-url'), false);
});

test('validation errors match the client field codes', async () => {
  const { env } = makeEnv();
  const bad = { name: '', email: 'nope', market: 'US', topic: 'spam', message: 'short', locale: 'en', website: '' };
  const res = await route(req('/api/contact', { body: bad }), env, deps());
  assert.equal(res.status, 400);
  const data = await res.json();
  assert.equal(data.error, 'validation');
  assert.deepEqual(data.fields, { name: 'required', email: 'email', market: 'invalid', topic: 'invalid', message: 'too_short' });
});

test('honeypot filled: 200 ok without sending or verifying turnstile', async () => {
  const { env, sent } = makeEnv();
  let fetchCalled = false;
  const res = await route(
    req('/api/contact', { body: { ...validBody, website: 'http://spam.example' } }),
    env,
    deps(async () => {
      fetchCalled = true;
      return passingTurnstileFetch();
    })
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(sent.length, 0);
  assert.equal(fetchCalled, false);
});

test('turnstile failure returns 403 captcha and does not send', async () => {
  const { env, sent } = makeEnv();
  const res = await route(req('/api/contact', { body: validBody }), env, deps(failingTurnstileFetch));
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'captcha');
  assert.equal(sent.length, 0);
});

test('turnstile siteverify network failure returns 500 server', async () => {
  const { env, sent } = makeEnv();
  const res = await route(
    req('/api/contact', { body: validBody }),
    env,
    deps(async () => {
      throw new Error('network down');
    })
  );
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error, 'server');
  assert.equal(sent.length, 0);
});

test('missing TURNSTILE_SECRET fails closed with 500', async () => {
  const { env, sent } = makeEnv({ TURNSTILE_SECRET: undefined });
  const res = await route(req('/api/contact', { body: validBody }), env, deps());
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error, 'server');
  assert.equal(sent.length, 0);
});

test('missing CONTACT_TO returns 500 after turnstile passes, without sending', async () => {
  const { env, sent } = makeEnv({ CONTACT_TO: undefined });
  const res = await route(req('/api/contact', { body: validBody }), env, deps());
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error, 'server');
  assert.equal(sent.length, 0);
});

test('success: 200 ok, exactly one send, correct From/To/Reply-To and decodable non-ASCII subject/body', async () => {
  const { env, sent } = makeEnv({ CONTACT_TO: 'maintainer-placeholder@example.com' });
  const body = { ...validBody, name: '陳小姐', message: 'สวัสดีครับ อยากทราบว่ามีสินค้านี้ไหม? Xin chào!' };
  const res = await route(req('/api/contact', { body }), env, deps());
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(sent.length, 1);

  const msg = sent[0];
  assert.ok(msg instanceof FakeEmailMessage);
  assert.equal(msg.from, 'contact@taiwanhaul.com');
  assert.equal(msg.to, 'maintainer-placeholder@example.com');

  const raw = msg.raw;
  const [headerBlock, ...bodyParts] = raw.split('\r\n\r\n');
  const b64Body = bodyParts.join('\r\n\r\n').replace(/\r\n/g, '');
  const decodedBody = Buffer.from(b64Body, 'base64').toString('utf8');
  assert.match(decodedBody, /陳小姐/);
  assert.match(decodedBody, /สวัสดีครับ/);
  assert.match(decodedBody, /Xin chào!/);

  assert.match(headerBlock, /^From: contact@taiwanhaul\.com\r$/m);
  assert.match(headerBlock, /^To: maintainer-placeholder@example\.com\r$/m);
  assert.match(headerBlock, /^Reply-To: ana@example\.com\r$/m);
  assert.match(headerBlock, /^MIME-Version: 1\.0\r$/m);
  assert.match(headerBlock, /^Content-Type: text\/plain; charset=UTF-8\r$/m);
  assert.match(headerBlock, /^Content-Transfer-Encoding: base64\r?$/m);
  assert.match(headerBlock, /^Message-ID: <.+@taiwanhaul\.com>\r$/m);

  const subjectLine = headerBlock.split('\r\n').find((l) => l.startsWith('Subject:'));
  assert.ok(subjectLine);
  const encodedWords = [...subjectLine.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)].map((m) => m[1]);
  assert.ok(encodedWords.length > 0, 'subject should be RFC 2047 encoded');
  const decodedSubject = encodedWords.map((w) => Buffer.from(w, 'base64').toString('utf8')).join('');
  assert.match(decodedSubject, /陳小姐/);
});

test('turnstile remoteip is forwarded from CF-Connecting-IP', async () => {
  const { env } = makeEnv();
  let seenBody: URLSearchParams | undefined;
  await route(
    req('/api/contact', { body: validBody, headers: { 'CF-Connecting-IP': '203.0.113.5' } }),
    env,
    deps(async (_url, opts) => {
      if (!(opts?.body instanceof URLSearchParams)) throw new Error('expected URLSearchParams body');
      seenBody = opts.body;
      return passingTurnstileFetch();
    })
  );
  assert.ok(seenBody);
  assert.equal(seenBody.get('remoteip'), '203.0.113.5');
  assert.equal(seenBody.get('response'), 'dummy-token');
});

test('verifyTurnstile returns false on failure and true on success', async () => {
  assert.equal(await verifyTurnstile({ token: 't', secret: 's', fetchImpl: passingTurnstileFetch }), true);
  assert.equal(await verifyTurnstile({ token: 't', secret: 's', fetchImpl: failingTurnstileFetch }), false);
  assert.equal(await verifyTurnstile({ token: '', secret: 's', fetchImpl: passingTurnstileFetch }), false, 'empty token never verifies');
});

test('mime: header injection attempts are rejected', () => {
  assert.throws(() => assertSafeHeaderValue('ok\r\nBcc: evil@example.com', 'x'));
  assert.throws(() =>
    buildRawEmail({
      from: 'a@b.com',
      to: 'c@d.com\r\nBcc: evil@example.com',
      replyTo: 'e@f.com',
      subject: 'hi',
      date: 'Tue, 24 Sep 2026 00:00:00 GMT',
      messageId: buildMessageId(),
      body: 'hello',
    })
  );
});

test('mime: buildRawEmail wraps base64 body at 76 chars and uses CRLF', () => {
  const raw = buildRawEmail({
    from: 'a@b.com',
    to: 'c@d.com',
    replyTo: 'e@f.com',
    subject: 'Subject',
    date: 'Tue, 24 Sep 2026 00:00:00 GMT',
    messageId: buildMessageId(),
    body: 'x'.repeat(300),
  });
  const bodyPart = raw.split('\r\n\r\n')[1];
  const lines = bodyPart.split('\r\n').filter(Boolean);
  for (const line of lines.slice(0, -1)) assert.ok(line.length <= 76);
});

const upstreamFx = { result: 'success', time_last_update_unix: 1_795_651_201, rates: { TWD: 1, SGD: 0.04, MYR: 0.14, THB: 1.1, VND: 800, PHP: 1.8, BAD: 0 } };
const fxFetch = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
type SearchJson = { results: { offers: { localEstimate?: unknown }[] }[] };
const searchBody = (market = 'SG') => ({
  query: 'tea', locale: 'en', market, searchTerms: ['茶'],
  results: [{ id: 'p', brand: 'b', name: 'n', model: 'm', variant: { id: 'v', name: 'v' }, offers: [
    { id: 'o1', merchant: { id: 'm', name: 'M', platform: { id: 'p', name: 'P' } }, outboundLink: 'https://shop.example/1', amount: 500, checkedOn: '2026-11-25' },
    { id: 'o2', merchant: { id: 'm', name: 'M', platform: { id: 'p', name: 'P' } }, outboundLink: 'https://shop.example/2', amount: null, checkedOn: null },
  ] }],
});
const schema = readFileSync(new URL('../../search-api/migrations/0002_fx_rates.sql', import.meta.url), 'utf8');
const storedRates = JSON.stringify({ TWD: 1, SGD: 25, MYR: 1 / 0.14, THB: 1 / 1.1, VND: 1 / 800, PHP: 1 / 1.8 });
const fxDate = '2026-11-26';
function fxDatabase(migrated = true) {
  const sqlite = new Database(':memory:');
  if (migrated) sqlite.exec(schema);
  let prepares = 0;
  const env: FxEnv = { DB: { prepare(sql) {
    prepares++;
    const stmt = sqlite.query(sql);
    return {
      first: async <T = unknown>() => {
        const row = stmt.get();
        if (!row) return null;
        if ('fx_date' in row) {
          return { fx_date: String(row.fx_date), rates_json: String(row.rates_json), fetched_at: Number(row.fetched_at) } as T;
        }
        return row as T;
      },
      bind: (...args) => ({ run: async () => stmt.run(...args) }),
    };
  } } };
  const seed = (hoursAgo: number, json = storedRates, date = fxDate) => sqlite.query('INSERT INTO fx_rates (id, fx_date, rates_json, updated_at, fetched_at) VALUES (1, ?, ?, ?, ?)').run(
    date, json, 1_795_651_201, Math.floor(Date.now() / 1000) - hoursAgo * 3600);
  return { env, sqlite, seed, prepares: () => prepares };
}

function searchRoute(body: unknown, env: FxEnv, fetchImpl: typeof fetch) {
  return route(req('/api/search?q=tea', { method: 'GET' }), env, {
    fetchImpl,
    search: async () => new Response(JSON.stringify(body, null, 2), { headers: { 'Content-Type': 'application/json', 'X-Upstream': 'yes' } }),
  });
}

test('search adds Local Estimates from D1 without fetching or exposing rates', async () => {
  const db = fxDatabase();
  db.seed(1);
  let fetches = 0;
  const noFetch = async () => { fetches++; return new Response(null, { status: 502 }); };
  const response = await searchRoute(searchBody('SG'), db.env, noFetch);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('X-Upstream'), 'yes');
  const body = await response.json() as SearchJson;
  // 1 TWD = 0.04 SGD, so 500 TWD = 20 SGD
  assert.deepEqual(body.results[0].offers[0].localEstimate, { amount: 20, currency: 'SGD', fxDate: '2026-11-26' });
  assert.equal(body.results[0].offers[1].localEstimate, undefined);
  assert.equal(JSON.stringify(body).includes('twdPerUnit'), false);
  const vn = await (await searchRoute(searchBody('VN'), db.env, noFetch)).json() as SearchJson;
  assert.deepEqual(vn.results[0].offers[0].localEstimate, { amount: 400_000, currency: 'VND', fxDate: '2026-11-26' });
  assert.equal(fetches, 0);
  db.sqlite.close();
});

test('empty results and unpriced Offers do not touch D1', async () => {
  const db = fxDatabase(false);
  for (const results of [[], [{ offers: [{ amount: null }] }]]) {
    const body = { market: 'SG', results };
    const response = await searchRoute(body, db.env, fxFetch(upstreamFx));
    assert.equal(await response.text(), JSON.stringify(body, null, 2));
  }
  assert.equal(db.prepares(), 0);
  db.sqlite.close();
});

test('missing table, empty table, corrupt JSON and 49h-old FX preserve exact search content', async () => {
  for (const scenario of ['missing table', 'empty', 'bad json', 'incomplete', '49h']) {
    const db = fxDatabase(scenario !== 'missing table');
    if (scenario === 'bad json') db.seed(1, '{broken');
    if (scenario === 'incomplete') db.seed(1, '{"SGD":25}');
    if (scenario === '49h') db.seed(49);
      const body = searchBody();
    const response = await searchRoute(body, db.env, fxFetch(upstreamFx));
    assert.equal(response.status, 200, scenario);
    assert.equal(response.headers.get('X-Upstream'), 'yes');
    assert.equal(await response.text(), JSON.stringify(body, null, 2), scenario);
    db.sqlite.close();
  }
});

test('searching with an empty or stale table never calls the upstream, even concurrently', async () => {
  for (const hours of [null, 25, 49]) {
    const db = fxDatabase();
    if (hours !== null) db.seed(hours);
    let fetches = 0;
    const spy = (async () => { fetches++; return Response.json(upstreamFx); }) as unknown as typeof fetch;
    await Promise.all([1, 2, 3, 4].map(() => searchRoute(searchBody(), db.env, spy)));
    assert.equal(fetches, 0, String(hours));
    db.sqlite.close();
  }
});

test('an older upstream snapshot never overwrites a newer stored one', async () => {
  const db = fxDatabase();
  db.seed(1);
  const original = globalThis.fetch;
  try {
    globalThis.fetch = fxFetch({ ...upstreamFx, time_last_update_unix: 1_795_651_201 - 86_400 });
    const work: Promise<void>[] = [];
    scheduled({}, db.env, { waitUntil: (p) => work.push(p) });
    await Promise.all(work);
  } finally { globalThis.fetch = original; }
  const row = db.sqlite.query('SELECT fx_date, updated_at FROM fx_rates').get();
  assert.deepEqual(row, { fx_date: fxDate, updated_at: 1_795_651_201 });
  db.sqlite.close();
});

test('the public /api/fx rate table no longer exists', async () => {
  for (const method of ['GET', 'POST']) {
    const response = await route(req('/api/fx', { method }), {}, { fetchImpl: fxFetch(upstreamFx) });
    assert.equal(response.status, 404);
  }
});

test('scheduled refresh stores only validated rates and never overwrites a good row on failure', async () => {
  const db = fxDatabase();
  const original = globalThis.fetch;
  async function tick(fetchImpl: typeof fetch) {
    const work: Promise<void>[] = [];
    globalThis.fetch = fetchImpl;
    scheduled({}, db.env, { waitUntil: (promise) => work.push(promise) });
    assert.equal(work.length, 1);
    await Promise.all(work);
  }
  try {
    let endpoint: unknown;
    let signal: AbortSignal | null | undefined;
    await tick(async (url, init) => {
      endpoint = url;
      signal = init?.signal;
      return Response.json(upstreamFx);
    });
    assert.equal(endpoint, 'https://open.er-api.com/v6/latest/TWD');
    assert.ok(signal instanceof AbortSignal);
    const select = db.sqlite.query('SELECT * FROM fx_rates');
    const good = select.get();
    assert.ok(good);
    assert.equal(good.id, 1);
    assert.equal(good.fx_date, fxDate);
    assert.equal(JSON.parse(String(good.rates_json)).SGD, 25);
    assert.ok(Math.abs(Number(good.fetched_at) - Date.now() / 1000) < 5);
    const { SGD: _omit, ...missingSgd } = upstreamFx.rates;
    for (const fetchImpl of [
      fxFetch('down', 502), fxFetch({ result: 'error' }), fxFetch({ ...upstreamFx, rates: null }),
      fxFetch({ ...upstreamFx, rates: missingSgd }), fxFetch({ ...upstreamFx, rates: { ...upstreamFx.rates, THB: 0 } }),
      fxFetch({ ...upstreamFx, time_last_update_unix: -1 }), async () => new Response('{broken'),
      fxFetch({ ...upstreamFx, time_last_update_unix: 253_402_300_800 }), // Beyond YYYY-MM-DD.
      async () => { throw new DOMException('timed out', 'TimeoutError'); },
    ]) {
      await tick(fetchImpl);
      assert.deepEqual(select.all(), [good]);
    }
  } finally {
    globalThis.fetch = original;
    db.sqlite.close();
  }
});

const TEST_SHA = '1234567890abcdef1234567890abcdef12345678';

test('GET /api/health returns 200 ok with SHA and fresh FX, without exposing rates', async () => {
  const db = fxDatabase();
  db.seed(2);
  try {
    const response = await route(req('/api/health', { method: 'GET' }), { ...db.env, GIT_SHA: TEST_SHA });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const raw = await response.text();
    assert.equal(raw.includes('twdPerUnit'), false);
    assert.equal(raw.includes('SGD'), false);
    const body = JSON.parse(raw) as HealthResponse;
    assert.equal(body.status, 'ok');
    assert.equal(body.sha, TEST_SHA);
    assert.deepEqual(body.checks, { d1: 'ok', fx: 'ok' });
    assert.equal(body.fxDate, fxDate);
    assert.ok(typeof body.fxAgeSeconds === 'number' && body.fxAgeSeconds >= 7190 && body.fxAgeSeconds <= 7210);
  } finally {
    db.sqlite.close();
  }
});

test('GET /api/health returns 200 degraded when D1 is up but FX is missing, stale, or invalid', async () => {
  const cases: { name: string; migrated: boolean; seed?: [number, string?]; wantFx: HealthResponse['checks']['fx'] }[] = [
    { name: 'missing table', migrated: false, wantFx: 'missing' },
    { name: 'empty table', migrated: true, wantFx: 'missing' },
    { name: 'stale 49h', migrated: true, seed: [49], wantFx: 'stale' },
    { name: 'bad json', migrated: true, seed: [1, '{broken'], wantFx: 'invalid' },
    { name: 'incomplete rates', migrated: true, seed: [1, '{"TWD":1,"SGD":25}'], wantFx: 'invalid' },
    { name: 'future fetched_at', migrated: true, seed: [-2], wantFx: 'invalid' },
  ];
  for (const c of cases) {
    const db = fxDatabase(c.migrated);
    if (c.seed) db.seed(c.seed[0], c.seed[1]);
    try {
      const response = await route(req('/api/health', { method: 'GET' }), { ...db.env, GIT_SHA: TEST_SHA });
      assert.equal(response.status, 200, c.name);
      const body = await response.json() as HealthResponse;
      assert.equal(body.status, 'degraded', c.name);
      assert.equal(body.sha, TEST_SHA, c.name);
      assert.deepEqual(body.checks, { d1: 'ok', fx: c.wantFx }, c.name);
      if (c.wantFx === 'stale') {
        assert.equal(body.fxDate, fxDate, c.name);
        assert.ok(typeof body.fxAgeSeconds === 'number' && body.fxAgeSeconds > 48 * 3600, c.name);
      } else {
        assert.equal(body.fxDate, null, c.name);
        assert.equal(body.fxAgeSeconds, null, c.name);
      }
    } finally {
      db.sqlite.close();
    }
  }
});

test('GET /api/health and /api/search handle malformed ISO-shaped fx_date without throwing', async () => {
  const db = fxDatabase();
  db.seed(1, storedRates, '2026-99-99');
  try {
    const health = await route(req('/api/health', { method: 'GET' }), { ...db.env, GIT_SHA: TEST_SHA });
    assert.equal(health.status, 200);
    const healthBody = await health.json() as HealthResponse;
    assert.equal(healthBody.status, 'degraded');
    assert.deepEqual(healthBody.checks, { d1: 'ok', fx: 'invalid' });

    const body = searchBody('SG');
    const search = await searchRoute(body, db.env, fxFetch(upstreamFx));
    assert.equal(search.status, 200);
    assert.equal(await search.text(), JSON.stringify(body, null, 2));
  } finally {
    db.sqlite.close();
  }
});

test('GET /api/health returns 503 unhealthy when fx_rates query hits operational D1 error after SELECT 1', async () => {
  const opErrorDb: HealthEnv = {
    GIT_SHA: TEST_SHA,
    DB: {
      prepare: (sql) => ({
        first: async <T = unknown>() => {
          if (sql.includes('fx_rates')) throw new Error('D1_TIMEOUT: database busy');
          return { 1: 1 } as T;
        },
        bind: () => ({ run: async () => {} }),
      }),
    },
  };
  const res = await route(req('/api/health', { method: 'GET' }), opErrorDb);
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), {
    status: 'unhealthy',
    sha: TEST_SHA,
    checks: { d1: 'error', fx: 'unknown' },
    fxDate: null,
    fxAgeSeconds: null,
  });
});

test('GET /api/health returns 503 unhealthy on D1 failure and 405 for non-GET', async () => {
  const brokenDb: HealthEnv = {
    GIT_SHA: TEST_SHA,
    DB: { prepare: () => ({ first: async () => { throw new Error('D1_ERROR'); }, bind: () => ({ run: async () => {} }) }) },
  };
  const down = await route(req('/api/health', { method: 'GET' }), brokenDb);
  assert.equal(down.status, 503);
  assert.equal(down.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await down.json(), {
    status: 'unhealthy',
    sha: TEST_SHA,
    checks: { d1: 'error', fx: 'unknown' },
    fxDate: null,
    fxAgeSeconds: null,
  });
  const post = await route(req('/api/health', { method: 'POST' }), brokenDb);
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('Allow'), 'GET');
});

test('/api/search emits Server-Timing and allowlisted structured JSON logs with zero raw query or PII', async () => {
  const db = fxDatabase();
  db.seed(1);
  const logs: SearchLogEntry[] = [];
  const sensitiveQuery = 'pineapple cake john@example.com 0912345678';
  try {
    // 1. Valid params + priced offer -> fxApplied: true, Server-Timing present.
    const okRes = await route(
      req(`/api/search?q=${encodeURIComponent(sensitiveQuery)}&locale=en&market=SG`, { method: 'GET' }),
      db.env,
      {
        search: async () => new Response(JSON.stringify({ ...searchBody('SG'), query: sensitiveQuery, searchTerms: [sensitiveQuery] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
        log: (entry) => logs.push(entry),
      },
    );
    assert.equal(okRes.status, 200);
    assert.match(okRes.headers.get('Server-Timing') ?? '', /^search;dur=\d+\.\d, fx;dur=\d+\.\d, total;dur=\d+\.\d$/);

    // 2. PII stuffed into locale/market params -> allowlist coerces to 'invalid'.
    await route(
      req(`/api/search?q=${encodeURIComponent(sensitiveQuery)}&locale=alice@example.com&market=0987654321`, { method: 'GET' }),
      db.env,
      {
        search: async () => new Response(JSON.stringify({ error: 'invalid_params' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }),
        log: (entry) => logs.push(entry),
      },
    );

    // 3. Upstream throws -> 500 with Server-Timing and fixed errorCode (no raw exception message).
    const errRes = await route(
      req(`/api/search?q=${encodeURIComponent(sensitiveQuery)}&locale=th&market=TH`, { method: 'GET' }),
      db.env,
      {
        search: async () => { throw new Error(`leak ${sensitiveQuery}`); },
        log: (entry) => logs.push(entry),
      },
    );
    assert.equal(errRes.status, 500);
    assert.match(errRes.headers.get('Server-Timing') ?? '', /^search;dur=\d+\.\d, total;dur=\d+\.\d$/);
  } finally {
    db.sqlite.close();
  }

  assert.equal(logs.length, 3);
  const expectedKeys = ['coldStart', 'errorCode', 'event', 'fxApplied', 'fxMs', 'locale', 'market', 'queryLength', 'resultCount', 'searchMs', 'status', 'totalMs'];
  for (const entry of logs) {
    assert.deepEqual(Object.keys(entry).sort(), expectedKeys);
    const serialized = JSON.stringify(entry);
    for (const forbidden of ['pineapple', 'john@example.com', '0912345678', 'alice@example.com', '0987654321', 'leak']) {
      assert.equal(serialized.includes(forbidden), false, `log leaked ${forbidden}: ${serialized}`);
    }
    assert.equal(entry.queryLength, sensitiveQuery.length);
  }
  assert.equal(logs[0].status, 200);
  assert.equal(logs[0].locale, 'en');
  assert.equal(logs[0].market, 'SG');
  assert.equal(logs[0].resultCount, 1);
  assert.equal(logs[0].fxApplied, true);
  assert.equal(logs[0].errorCode, null);

  assert.equal(logs[1].status, 400);
  assert.equal(logs[1].locale, 'invalid');
  assert.equal(logs[1].market, 'invalid');
  assert.equal(logs[1].errorCode, 'http_400');

  assert.equal(logs[2].status, 500);
  assert.equal(logs[2].locale, 'th');
  assert.equal(logs[2].market, 'TH');
  assert.equal(logs[2].errorCode, 'search_unavailable');
});

test('scripts/smoke.sh passes on healthy/degraded-FX and fails on SHA mismatch or D1 failure', async () => {
  let healthStatus = 200;
  let healthBody: HealthResponse = {
    status: 'ok',
    sha: TEST_SHA,
    checks: { d1: 'ok', fx: 'ok' },
    fxDate,
    fxAgeSeconds: 120,
  };
  let healthCalls = 0;
  let healthSequence: Array<{ status: number; body: HealthResponse }> | null = null;
  let healthRawResponse: { status: number; contentType: string; body: string } | null = null;
  const server = createServer((request, res) => {
    const path = (request.url ?? '/').split('?', 1)[0];
    if (path === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<title>TaiwanHaul</title>'); return; }
    if (path === '/privacy') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<title>Privacy Notice</title>'); return; }
    if (path === '/robots.txt') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('User-agent: *\n'); return; }
    if (path === '/llms.txt') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('# TaiwanHaul\n'); return; }
    if (path === '/assets/fonts/TwemojiCountryFlags.woff2') { res.writeHead(200, { 'Content-Type': 'font/woff2' }); res.end('wOF2mock'); return; }
    if (path === '/api/health') {
      healthCalls += 1;
      if (healthRawResponse) {
        res.writeHead(healthRawResponse.status, { 'Content-Type': healthRawResponse.contentType });
        res.end(healthRawResponse.body);
        return;
      }
      const next = healthSequence ? healthSequence[Math.min(healthCalls - 1, healthSequence.length - 1)] : { status: healthStatus, body: healthBody };
      res.writeHead(next.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(next.body));
      return;
    }
    if (path === '/api/search') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"results":[]}'); return; }
    if (path === '/api/contact') { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end('{"ok":false,"error":"validation","fields":{}}'); return; }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const smokePath = fileURLToPath(new URL('../../../scripts/smoke.sh', import.meta.url));

  const runSmoke = (expectedSha?: string, extraEnv?: Record<string, string>) => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn('bash', expectedSha ? [smokePath, baseUrl, expectedSha] : [smokePath, baseUrl], {
      env: { ...process.env, ...extraEnv },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });

  try {
    // 1. Healthy + matching SHA -> pass
    const healthy = await runSmoke(TEST_SHA);
    assert.equal(healthy.status, 0, healthy.stdout + healthy.stderr);

    // 2. Degraded FX (200) + matching SHA -> pass
    healthStatus = 200;
    healthBody = { status: 'degraded', sha: TEST_SHA, checks: { d1: 'ok', fx: 'stale' }, fxDate, fxAgeSeconds: 200_000 };
    const degraded = await runSmoke(TEST_SHA);
    assert.equal(degraded.status, 0, degraded.stdout + degraded.stderr);

    // 3. SHA mismatch after retries exhausted -> fail
    healthCalls = 0;
    const badSha = await runSmoke('deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', {
      SMOKE_HEALTH_RETRIES: '2',
      SMOKE_HEALTH_RETRY_DELAY: '0',
    });
    assert.notEqual(badSha.status, 0);
    assert.equal(healthCalls, 3);
    assert.match(badSha.stdout, /FAIL \/api\/health/);

    // 4. D1 failure (503) -> fails immediately without retrying
    healthCalls = 0;
    healthStatus = 503;
    healthBody = { status: 'unhealthy', sha: TEST_SHA, checks: { d1: 'error', fx: 'unknown' }, fxDate: null, fxAgeSeconds: null };
    const d1Down = await runSmoke(TEST_SHA, {
      SMOKE_HEALTH_RETRIES: '3',
      SMOKE_HEALTH_RETRY_DELAY: '0',
    });
    assert.notEqual(d1Down.status, 0);
    assert.equal(healthCalls, 1);
    assert.match(d1Down.stdout, /FAIL \/api\/health/);

    // 5. Legacy pre-#70 Worker (404 /api/health) with SMOKE_SKIP_HEALTH=1 -> pass without claiming SHA check
    healthStatus = 404;
    const legacy = await runSmoke(undefined, { SMOKE_SKIP_HEALTH: '1' });
    assert.equal(legacy.status, 0, legacy.stdout + legacy.stderr);
    assert.match(legacy.stdout, /skip \/api\/health/);

    // 6. SMOKE_SKIP_HEALTH=1 combined with expected-sha -> usage error (exit 2)
    const skipWithSha = await runSmoke(TEST_SHA, { SMOKE_SKIP_HEALTH: '1' });
    assert.equal(skipWithSha.status, 2);

    // 7. Invalid SMOKE_SKIP_HEALTH value -> usage error (exit 2)
    const badSkip = await runSmoke(undefined, { SMOKE_SKIP_HEALTH: 'yes' });
    assert.equal(badSkip.status, 2);

    // 8. Transient stale SHA during edge propagation -> retries and passes once target SHA appears
    const staleSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    healthCalls = 0;
    healthSequence = [
      { status: 200, body: { status: 'ok', sha: staleSha, checks: { d1: 'ok', fx: 'ok' }, fxDate, fxAgeSeconds: 120 } },
      { status: 200, body: { status: 'ok', sha: staleSha, checks: { d1: 'ok', fx: 'ok' }, fxDate, fxAgeSeconds: 120 } },
      { status: 200, body: { status: 'ok', sha: TEST_SHA, checks: { d1: 'ok', fx: 'ok' }, fxDate, fxAgeSeconds: 120 } },
    ];
    const propagated = await runSmoke(TEST_SHA, {
      SMOKE_HEALTH_RETRIES: '3',
      SMOKE_HEALTH_RETRY_DELAY: '0',
    });
    healthSequence = null;
    assert.equal(propagated.status, 0, propagated.stdout + propagated.stderr);
    assert.equal(healthCalls, 3);
    assert.match(propagated.stdout, /wait \/api\/health: sha=a{40}/);
    assert.match(propagated.stdout, new RegExp(`ok   /api/health \\(ok, sha=${TEST_SHA}\\)`));

    // 9. Invalid SMOKE_HEALTH_RETRIES / SMOKE_HEALTH_RETRY_DELAY (negative, leading zero, out of range, overflow, non-numeric) -> usage error (exit 2)
    for (const bad of ['-1', '08', '61', '99999999999999999999', 'fast']) {
      const badRetries = await runSmoke(TEST_SHA, { SMOKE_HEALTH_RETRIES: bad });
      assert.equal(badRetries.status, 2, `expected exit 2 for SMOKE_HEALTH_RETRIES=${bad}`);
      const badDelay = await runSmoke(TEST_SHA, { SMOKE_HEALTH_RETRY_DELAY: bad });
      assert.equal(badDelay.status, 2, `expected exit 2 for SMOKE_HEALTH_RETRY_DELAY=${bad}`);
    }

    // 10. Non-propagation health failures (HTML fallback, malformed JSON, unknown SHA) -> fail immediately without retrying
    healthCalls = 0;
    healthRawResponse = { status: 200, contentType: 'text/html', body: '<title>TaiwanHaul</title>' };
    const htmlFallback = await runSmoke(TEST_SHA, { SMOKE_HEALTH_RETRIES: '3', SMOKE_HEALTH_RETRY_DELAY: '0' });
    assert.notEqual(htmlFallback.status, 0);
    assert.equal(healthCalls, 1);

    healthCalls = 0;
    healthRawResponse = { status: 200, contentType: 'application/json', body: '{malformed' };
    const malformedJson = await runSmoke(TEST_SHA, { SMOKE_HEALTH_RETRIES: '3', SMOKE_HEALTH_RETRY_DELAY: '0' });
    assert.notEqual(malformedJson.status, 0);
    assert.equal(healthCalls, 1);

    healthRawResponse = null;
    healthCalls = 0;
    healthStatus = 200;
    healthBody = { status: 'ok', sha: 'unknown', checks: { d1: 'ok', fx: 'ok' }, fxDate, fxAgeSeconds: 120 };
    const unknownSha = await runSmoke(TEST_SHA, { SMOKE_HEALTH_RETRIES: '3', SMOKE_HEALTH_RETRY_DELAY: '0' });
    assert.notEqual(unknownSha.status, 0);
    assert.equal(healthCalls, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
