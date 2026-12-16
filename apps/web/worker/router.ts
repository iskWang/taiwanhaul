// Pure request router for /api/*. Everything else is not this Worker's concern:
// wrangler.json scopes run_worker_first to /api/*, so other paths never reach it.
import type { Dependencies, Env } from './handle-contact.ts';
import { handleContact } from './handle-contact.ts';
import { withLocalEstimates } from './fx.ts';
import { handleHealth, type HealthEnv } from './health.ts';

const ALLOWED_LOCALES: Record<string, true> = {
  en: true, 'zh-TW': true, 'zh-CN': true, th: true, vi: true, ms: true, fil: true,
};
const ALLOWED_MARKETS: Record<string, true> = {
  SG: true, MY: true, TH: true, VN: true, PH: true,
};

let searchIsolateCold = true;

/** Allowlisted structured log for /api/search: coarse counts, codes, and timings only — never raw Query text or PII. */
export type SearchLogEntry = {
  event: 'api_search';
  status: number;
  queryLength: number;
  locale: string | null;
  market: string | null;
  resultCount: number | null;
  fxApplied: boolean;
  coldStart: boolean;
  searchMs: number;
  fxMs: number;
  totalMs: number;
  errorCode: string | null;
};

export type RouteDeps = Dependencies & {
  search?: (request: Request) => Promise<Response>;
  log?: (entry: SearchLogEntry) => void;
};

function allowlisted(value: string | null, allowed: Record<string, true>): string | null {
  if (value === null) return null;
  return Object.hasOwn(allowed, value) ? value : 'invalid';
}

function roundMs(ms: number): number {
  return Math.round(ms * 10) / 10;
}

function json(status: number, body: unknown, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
  });
}


export async function route(request: Request, env: Env & HealthEnv, deps: RouteDeps): Promise<Response | null> {
  const url = new URL(request.url);

  if (url.pathname === '/api/health') {
    if (request.method !== 'GET') return json(405, { error: 'method_not_allowed' }, { Allow: 'GET' });
    return handleHealth(env);
  }

  if (url.pathname === '/api/contact') {
    if (request.method !== 'POST') {
      return json(405, { ok: false, error: 'server' }, { Allow: 'POST' });
    }
    return handleContact(request, env, deps);
  }

  if (url.pathname === '/api/search') {
    if (request.method !== 'GET') return json(405, { error: 'method_not_allowed' }, { Allow: 'GET' });
    const emit = deps.log ?? ((entry: SearchLogEntry) => console.log(JSON.stringify(entry)));
    const coldStart = searchIsolateCold;
    searchIsolateCold = false;
    const queryLength = (url.searchParams.get('q') ?? '').length;
    const locale = allowlisted(url.searchParams.get('locale'), ALLOWED_LOCALES);
    const market = allowlisted(url.searchParams.get('market'), ALLOWED_MARKETS);
    const t0 = performance.now();
    let searchMs = 0;
    let fxMs = 0;
    try {
      if (!deps.search) throw new Error('search unavailable');
      const upstream = await deps.search(request);
      const tSearch = performance.now();
      searchMs = roundMs(tSearch - t0);
      const { response, resultCount, fxApplied } = await withLocalEstimates(upstream, env);
      const tEnd = performance.now();
      fxMs = roundMs(tEnd - tSearch);
      const totalMs = roundMs(tEnd - t0);
      const serverTiming = `search;dur=${searchMs.toFixed(1)}, fx;dur=${fxMs.toFixed(1)}, total;dur=${totalMs.toFixed(1)}`;
      emit({
        event: 'api_search',
        status: response.status,
        queryLength,
        locale,
        market,
        resultCount,
        fxApplied,
        coldStart,
        searchMs,
        fxMs,
        totalMs,
        errorCode: response.status >= 400 ? `http_${response.status}` : null,
      });
      const headers = new Headers(response.headers);
      headers.set('Server-Timing', serverTiming);
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    } catch {
      const tEnd = performance.now();
      searchMs = roundMs(tEnd - t0);
      const totalMs = searchMs;
      const serverTiming = `search;dur=${searchMs.toFixed(1)}, total;dur=${totalMs.toFixed(1)}`;
      emit({
        event: 'api_search',
        status: 500,
        queryLength,
        locale,
        market,
        resultCount: null,
        fxApplied: false,
        coldStart,
        searchMs,
        fxMs: 0,
        totalMs,
        errorCode: 'search_unavailable',
      });
      return json(500, { error: 'search_unavailable' }, { 'Server-Timing': serverTiming });
    }
  }

  if (url.pathname.startsWith('/api/')) {
    return json(404, { ok: false, error: 'server' });
  }

  return null;
}
