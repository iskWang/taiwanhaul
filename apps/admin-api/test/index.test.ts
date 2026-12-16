import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import workerEntry from '../src/index.ts';
const worker = workerEntry as unknown as { fetch(request: Request, env: unknown): Promise<Response> };

const schema = readFileSync(new URL('../../search-api/migrations/0001_product_index.sql', import.meta.url), 'utf8');
const brandMigration = readFileSync(new URL('../../search-api/migrations/0003_brand_direct_shops.sql', import.meta.url), 'utf8');
const fixtureSql = readFileSync(new URL('../../search-api/testdata/fixture.sql', import.meta.url), 'utf8');
const fingerprint = 'ab'.repeat(32);
const cert = { certPresented: '1', certVerified: 'SUCCESS', certRevoked: '0', certFingerprintSHA256: fingerprint.toUpperCase() };
const migration = { migrations: [{ version: 1, name: 'product_index', sql: schema }] };
type TestStatement = { sql: string; args: unknown[]; bind(...values: unknown[]): TestStatement; run(): Promise<{ success: true }>; all(): Promise<{ results: Record<string, unknown>[] }> };

function request(path: string, body: unknown, tls: unknown = cert, method = 'POST'): Request {
  const req = new Request(`https://admin.taiwanhaul.com${path}`, {
    method,
    body: method === 'GET' ? undefined : JSON.stringify(body),
  });
  Object.defineProperty(req, 'cf', { value: { tlsClientAuth: tls } });
  return req;
}

function database() {
  const sqlite = new Database(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  let batches = 0;
  const prepare = (sql: string, args: unknown[] = []): TestStatement => ({
    sql, args,
    bind: (...values: unknown[]) => prepare(sql, values),
    run: async () => (sqlite.query(sql).run(...args), { success: true }),
    all: async () => ({ results: sqlite.query(sql).all(...args) }),
  });
  const env = {
    ADMIN_CERT_FINGERPRINTS: ` , ${fingerprint}, ${'cd'.repeat(32)} `,
    DB: {
      prepare,
      batch: async (queries: TestStatement[]) => {
        batches++;
        return sqlite.transaction(() => queries.map(({ sql, args }) => {
          sqlite.query(sql).run(...args);
          return { success: true };
        }))();
      },
    },
  };
  return { env, sqlite, batches: () => batches };
}
function count(sqlite: Database, sql: string): unknown {
  const row = sqlite.query(sql).get();
  assert.ok(row);
  return row.n;
}


test('authentication fails closed before body parsing or database access', async () => {
  const env = { ADMIN_CERT_FINGERPRINTS: fingerprint, get DB() { throw new Error('DB touched'); } };
  for (const tls of [null, {}, { ...cert, certPresented: '0' }, { ...cert, certPresented: 1 },
    { ...cert, certVerified: 'FAIL' }, { ...cert, certVerified: undefined },
    { ...cert, certRevoked: '1' }, { ...cert, certRevoked: undefined },
    { ...cert, certRevoked: 0 }, { ...cert, certRevoked: '' }, { ...cert, certRevoked: null },
    { ...cert, certFingerprintSHA256: undefined }, { ...cert, certFingerprintSHA256: '' },
    { ...cert, certFingerprintSHA256: 'cd'.repeat(32) }]) {
    const req = request('/migrate', migration, tls);
    req.json = () => { throw new Error('Body read'); };
    const response = await worker.fetch(req, env);
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'forbidden' });
  }
  for (const allowlist of ['', ' , , ', undefined, null]) {
    const response = await worker.fetch(request('/seed', {}, cert), { ADMIN_CERT_FINGERPRINTS: allowlist });
    assert.equal(response.status, 403);
  }
  assert.equal((await worker.fetch(new Request('https://admin.taiwanhaul.com/migrate'), env)).status, 403);
});

test('verified and allowlisted revoked certificate cannot migrate', async () => {
  const { env, sqlite, batches } = database();
  const before = batches();
  const revoked = { ...cert, certRevoked: '1' };
  const response = await worker.fetch(request('/migrate', {
    migrations: [{ version: 2, name: 'revoked', sql: 'CREATE TABLE revoked_write (id TEXT)' }],
  }, revoked), env);
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: 'forbidden' });
  assert.equal(batches(), before);
  assert.equal(count(sqlite, "SELECT COUNT(*) n FROM sqlite_master WHERE name = 'revoked_write'"), 0);
  sqlite.close();
});

test('authenticated unknown paths, including seed, and GET do not parse bodies or access DB', async () => {
  for (const [path, method] of [['/migrate', 'GET'], ['/seed', 'GET'], ['/seed', 'POST'], ['/other', 'POST']]) {
    const req = request(path, {}, cert, method);
    req.json = () => { throw new Error('Body read'); };
    const response = await worker.fetch(req, { ADMIN_CERT_FINGERPRINTS: fingerprint });
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: 'not_found' });
  }
});

test('migrations apply ascending, once, and each version uses an atomic batch', async () => {
  const { env, sqlite, batches } = database();
  const body = { migrations: [
    { version: 2, name: 'second', sql: "INSERT INTO notes VALUES ('second');" },
    { version: 1, name: 'first', sql: "CREATE TABLE notes (value TEXT); INSERT INTO notes VALUES ('first');" },
  ] };
  const response = await worker.fetch(request('/migrate', body), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { applied: [1, 2] });
  assert.deepEqual(sqlite.query('SELECT value FROM notes').all(), [{ value: 'first' }, { value: 'second' }]);
  assert.equal(batches(), 2);
  assert.deepEqual(await (await worker.fetch(request('/migrate', body), env)).json(), { applied: [] });
  assert.equal(batches(), 2);
  sqlite.close();
});

test('SQL preserves quoted semicolons, comments and multi-statement triggers', async () => {
  const { env, sqlite } = database();
  const sql = `-- comment ;
    CREATE TABLE notes (value TEXT);
    CREATE TABLE audit (value TEXT);
    /* comment ; */ CREATE TRIGGER track AFTER INSERT ON notes BEGIN
      INSERT INTO audit VALUES (CASE WHEN NEW.value = 'a;b' THEN 'it''s;a' ELSE 'other' END);
      INSERT INTO audit VALUES ('second; entry');
    END;
    INSERT INTO notes VALUES ('a;b');`;
  const response = await worker.fetch(request('/migrate', { migrations: [{ version: 1, name: 'trigger', sql }] }), env);
  assert.equal(response.status, 200);
  assert.deepEqual(sqlite.query('SELECT value FROM audit').all(), [{ value: "it's;a" }, { value: 'second; entry' }]);
  sqlite.close();
});

test('broken migration rolls back its DDL and version row without leaking SQL', async () => {
  const { env, sqlite } = database();
  const response = await worker.fetch(request('/migrate', { migrations: [
    { version: 1, name: 'broken', sql: 'CREATE TABLE secret (id TEXT); INVALID SQL;' },
  ] }), env);
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: 'database' });
  assert.equal(count(sqlite, "SELECT COUNT(*) n FROM sqlite_master WHERE name = 'secret'"), 0);
  assert.equal(count(sqlite, 'SELECT COUNT(*) n FROM schema_migrations'), 0);
  sqlite.close();
});

test('invalid migration payloads do not write anything', async () => {
  const { env, sqlite } = database();
  for (const body of [null, [], {}, { migrations: {} }, { migrations: [null] },
    { migrations: [...migration.migrations, ...migration.migrations] },
    { migrations: [{ version: 0, name: 'zero', sql: 'SELECT 1' }] },
    { migrations: [{ version: 1, name: 'empty', sql: '-- only a comment' }] }]) {
    assert.equal((await worker.fetch(request('/migrate', body), env)).status, 400);
  }
  assert.equal(count(sqlite, 'SELECT COUNT(*) n FROM sqlite_master'), 0);
  sqlite.close();
});

test('0003_brand_direct_shops allows nullable platform_id and hides offers cleanly', async () => {
  const { env, sqlite } = database();
  const setup = await worker.fetch(request('/migrate', {
    migrations: [
      { version: 1, name: 'product_index', sql: schema },
      { version: 2, name: 'fixture_seed', sql: fixtureSql },
      { version: 3, name: 'brand_direct_shops', sql: brandMigration },
    ],
  }), env);
  assert.equal(setup.status, 200);
  assert.deepEqual(await setup.json(), { applied: [1, 2, 3] });
  assert.deepEqual(sqlite.query('PRAGMA foreign_key_check').all(), []);

  // Existing offers default to hidden = 0.
  assert.equal(count(sqlite, 'SELECT COUNT(*) n FROM offers WHERE hidden = 0'), 4);

  // Brand direct-shop Merchant with platform_id IS NULL and visible + hidden Offers.
  sqlite.exec(`
    INSERT INTO merchants (id, name, platform_id, platform_operated) VALUES ('m-brand', 'Brand Official Shop', NULL, 0);
    INSERT INTO products (id, brand, name, model, category) VALUES ('p-hidden-only', 'Hidden Brand', '鳳梨酥隱藏款', '', 'food');
    INSERT INTO variants (id, product_id, name) VALUES ('v-hidden-only', 'p-hidden-only', '6 入');
    INSERT INTO offers (id, variant_id, merchant_id, outbound_link, amount, checked_on, hidden) VALUES
      ('o-brand-visible', 'v1', 'm-brand', 'https://brand.example/p1', 420, '2026-12-15', 0),
      ('o-brand-hidden', 'v1', 'm-brand', 'https://brand.example/p1-old', 390, '2026-12-10', 1),
      ('o-only-hidden', 'v-hidden-only', 'm-brand', 'https://brand.example/hidden', 500, '2026-12-15', 1);
  `);

  assert.throws(() => {
    sqlite.exec("INSERT INTO offers (id, variant_id, merchant_id, outbound_link, hidden) VALUES ('o-bad', 'v1', 'm-brand', 'https://brand.example/bad', 2)");
  });

  // Search query: hidden-only product is excluded; brand direct-shop product is included.
  const variants = sqlite.query(`
    SELECT p.id, v.id AS variant_id
    FROM products AS p
    JOIN variants AS v ON v.product_id = p.id
    JOIN offers AS o ON o.variant_id = v.id AND o.hidden = 0
    JOIN merchants AS m ON m.id = o.merchant_id
    WHERE instr(lower(p.name), lower('鳳梨酥')) > 0
    GROUP BY p.id, v.id
    ORDER BY v.id ASC
  `).all() as { id: string; variant_id: string }[];
  assert.deepEqual(variants.map((r) => r.variant_id), ['v1', 'v2', 'v3']);

  // Offers query: LEFT JOIN platforms returns NULL platform for brand direct-shop and excludes hidden offers.
  const offers = sqlite.query(`
    SELECT o.id, m.id AS merchant_id, m.name AS merchant_name, pl.id AS platform_id, pl.name AS platform_name
    FROM offers AS o
    JOIN merchants AS m ON m.id = o.merchant_id
    LEFT JOIN platforms AS pl ON pl.id = m.platform_id
    WHERE o.variant_id = 'v1' AND o.hidden = 0
    ORDER BY o.id ASC
  `).all() as { id: string; merchant_id: string; merchant_name: string; platform_id: string | null; platform_name: string | null }[];
  assert.deepEqual(offers, [
    { id: 'o-brand-visible', merchant_id: 'm-brand', merchant_name: 'Brand Official Shop', platform_id: null, platform_name: null },
    { id: 'o1', merchant_id: 'm1', merchant_name: 'Example Mall', platform_id: 'pf1', platform_name: 'Example Mall' },
    { id: 'o3', merchant_id: 'm2', merchant_name: 'Third Party Shop', platform_id: 'pf1', platform_name: 'Example Mall' },
  ]);

  sqlite.close();
});

